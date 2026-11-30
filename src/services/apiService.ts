// Application API Service: Neon Database Backend & Google Drive Storage
// Implements Application Layer as specified in PRD Section 75

import {
  signInInstructor as authSignInInstructor,
  signUpInstructor as authSignUpInstructor,
  signOutNeonAuth as authSignOutInstructor,
  getCurrentAuthUser,
  mockClient as injectedClient,
} from './neonAuthClient';
import {
  getSubmissionSignedUrl,
  uploadQuizImage,
} from './driveStorageService';

export const isSupabaseConfigured = (): boolean =>
  typeof (injectedClient as any)?.isConfigured === 'function'
    ? (injectedClient as any).isConfigured()
    : Boolean(injectedClient);
export const supabase: any = injectedClient || null;
import { StorageService } from './storageService';
import {
  Course,
  Student,
  PracticePeriod,
  PracticeParticipant,
  LearningUnit,
  LearningMaterial,
  QuizDefinition,
  QuizQuestion,
  QuizAttemptResult,
  Assignment,
  UnitProgress,
  Submission,
  AttendanceRecord,
  Assessment,
  RemedialAssignment,
  FeedbackRule,
  InstructorProfile,
  PublicInstructorProfile,
  Announcement,
} from '../types';
import { getUnitAssignments } from '../utils/learningAssignments';
import { normalizeLearningUnitNumbers } from '../utils/learningUnitOrdering';
import { getCourseQualityComponents } from '../utils/qualityAssessment';

const isUuid = (value: string): boolean => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const databaseId = async (id: string, kind: string): Promise<string> => {
  if (isUuid(id)) return id;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${kind}:${id}`));
  const bytes = new Uint8Array(digest).slice(0, 16);
  bytes[6] = (bytes[6] & 15) | 128;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
};
const normalizeDeadline = (value: string): string => {
  const raw = String(value || '').trim();
  if (!raw) return new Date().toISOString();
  const normalized = raw
    .replace(/\s*WITA\s*$/i, '+08:00')
    .replace(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})(?::(\d{2}))?([+-]\d{2}:\d{2})?$/, (_match: string, date: string, time: string, seconds?: string, timezone?: string) => `${date}T${time}:${seconds || '00'}${timezone || ''}`);
  const parsed = new Date(normalized);
  return Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
};

const mapAttendancePercentage = (row: Record<string, any>): number => {
  const value = row.percentage;
  if (value !== null && value !== undefined && value !== '') {
    const percentage = Number(value);
    if (Number.isFinite(percentage) && percentage >= 0 && percentage <= 100) return percentage;
  }
  const attendanceDays = [row.day1, row.day2, row.day3, row.day4, row.day5];
  const presentDays = attendanceDays.filter(day => day === 'HADIR' || day === 'IZIN' || day === 'SAKIT').length;
  return Math.round((presentDays / attendanceDays.length) * 100);
};

// Student-readable material text must never contain answer keys. Quiz content
// is stored only in the normalized quiz tables, which expose a public view
// without correct_option_id.
const serializeMaterialContent = (material: LearningMaterial): string | null => (
  material.type === 'QUIZ'
    ? material.quiz?.description?.trim() || null
    : material.contentText || null
);
const mapQuizQuestion = (row: any, optionsByQuestion: Map<string, any[]>): QuizQuestion => ({
  id: row.id,
  prompt: row.prompt || '',
  imageUrl: row.image_url || undefined,
  explanation: row.explanation || undefined,
  options: (optionsByQuestion.get(row.id) || [])
    .sort((a: any, b: any) => Number(a.position || 0) - Number(b.position || 0))
    .map((option: any) => ({ id: option.id, text: option.option_text || '' })),
  ...(row.correct_option_id ? { correctOptionId: row.correct_option_id } : {}),
});

const isMissingQuizArchitecture = (error: any): boolean => /quiz_definitions|quiz_questions|quiz_options|relation .* does not exist|could not find the table/i.test(error?.message || '');

const mapAssignmentRow = (row: any): Assignment => ({
  id: row.id,
  unitId: row.unit_id,
  periodId: row.period_id,
  title: row.title,
  description: row.description || '',
  deadline: row.deadline,
  maxScore: row.max_score,
  allowedFileType: row.allowed_file_type,
  countdownEnabled: Boolean(row.countdown_enabled),
  countdownMinutes: Number(row.countdown_minutes) || undefined,
  countdownStartedAt: row.countdown_started_at || undefined,
  submissionType: (row.submission_type && row.submission_type !== 'ASSIGNMENT')
    ? row.submission_type
    : (/laporan|report/i.test(row.title || '') ? 'REPORT' : 'ASSIGNMENT'),
});

let neonBootstrapPromise: Promise<any> | null = null;
let lastNeonFetchTime = 0;
export function invalidateNeonBootstrapData(): void {
  neonBootstrapPromise = null;
  lastNeonFetchTime = 0;
}

export async function mutateNeon(action: string, payload: any): Promise<any> {
  if (typeof window === 'undefined') return null;
  const res = await fetch('/api/mutate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, payload }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error || `Gagal memproses ke database Neon (HTTP ${res.status})`);
  }
  invalidateNeonBootstrapData();
  return data;
}

async function getNeonBootstrapData(forceFresh = false): Promise<any> {
  if (typeof window === 'undefined') return null;
  const now = Date.now();
  if (!forceFresh && neonBootstrapPromise && (now - lastNeonFetchTime < 45000)) {
    return neonBootstrapPromise;
  }
  const url = forceFresh ? `/api/data?fresh=true&_ts=${now}` : '/api/data';
  neonBootstrapPromise = fetch(url, { cache: forceFresh ? 'no-store' : 'default' })
    .then(async res => {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      lastNeonFetchTime = Date.now();
      return await res.json();
    })
    .catch((err) => {
      neonBootstrapPromise = null;
      console.warn('Neon data fetch error:', err);
      return null;
    });
  return neonBootstrapPromise;
}

const normalizeSessionTokenValue = (token: any): string => {
  if (typeof token === 'string') return token.trim();
  if (token && typeof token === 'object' && typeof token.sessionToken === 'string') {
    return token.sessionToken.trim();
  }
  return '';
};

export class ApiService {
  static async refreshNeonBootstrapData(forceFresh = true): Promise<boolean> {
    if (forceFresh) {
      invalidateNeonBootstrapData();
    } else if (Date.now() - lastNeonFetchTime >= 45000) {
      neonBootstrapPromise = null;
    }
    const data = await getNeonBootstrapData(forceFresh);
    return Boolean(data);
  }

  static isLiveBackend(): boolean {
    if (typeof window !== 'undefined') {
      return true;
    }
    return isSupabaseConfigured();
  }

  // ====================================================================
  // AUTH
  // ====================================================================
    static async loginInstructor(email: string, password?: string): Promise<{ error: Error | null }> {
    if (password) {
      try {
        const res = await fetch('/api/instructor-auth', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password }),
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.success && data.user) {
          StorageService.saveInstructor(data.user);
          StorageService.setInstructorLoggedIn(true);
          return { error: null };
        }
        if (res.status === 401 || data.message) {
          return { error: new Error(data.message || 'Login gagal') };
        }
      } catch (e) {
        console.warn('Neon instructor auth endpoint error:', e);
      }
    }
    return authSignInInstructor(email, password);
  }

  static async signUpInstructor(
    email: string,
    password: string,
    name: string,
    department: string = 'Rekayasa Perancangan Mekanik',
    nip?: string
  ): Promise<{ user?: any; session?: any; error: Error | null }> {
    return authSignUpInstructor(email, password, name, department, nip);
  }

  static async logout(): Promise<void> {
    StorageService.setInstructorLoggedIn(false);
    try {
      await authSignOutInstructor();
    } catch {}
  }

  static async getCurrentInstructorId(): Promise<string | null> {
    if (typeof window !== 'undefined'
      && window.location.pathname.replace(/\/+$/, '').toLowerCase() === '/mahasiswa'
      && new URLSearchParams(window.location.search).get('student_reset') === '1') {
      return null;
    }
    // Prioritize Neon instructor session
    if (StorageService.isInstructorLoggedIn()) {
      const saved = StorageService.getInstructor();
      if (saved?.id) {
        if (saved.email?.toLowerCase() === 'rezaf@politekniksorowako.ac.id') {
          return '4b83c7b0-6293-428c-8c6c-840ec3210e38';
        }
        return saved.id;
      }
    }
    const user = await getCurrentAuthUser();
    if (user?.email?.toLowerCase() === 'rezaf@politekniksorowako.ac.id') {
      return '4b83c7b0-6293-428c-8c6c-840ec3210e38';
    }
    return user?.id || null;
  }


  // ====================================================================
  // INSTRUCTOR PROFILE
  // ====================================================================
  static async getInstructorProfile(userId?: string): Promise<InstructorProfile> {
    const saved = StorageService.getInstructor();
    if (saved?.id && (!userId || saved.id === userId)) {
      return saved;
    }
    try {
      const neon = await getNeonBootstrapData();
      if (userId && neon?.instructorDirectory?.[userId]) {
        const d = neon.instructorDirectory[userId];
        return {
          id: userId,
          email: saved?.email || '',
          name: d.name || 'Instruktur',
          nip: d.nip || undefined,
          department: d.department || 'Teknik Mesin',
          avatarUrl: d.avatarUrl || undefined,
        };
      }
    } catch {}
    if (!this.isLiveBackend() || !supabase || !userId) {
      return StorageService.getInstructor();
    }
    try {
      const { data, error } = await supabase
        .from('profiles')
        .select('*')
        .eq('id', userId)
        .single();
      if (error || !data) return StorageService.getInstructor();
      return {
        id: data.id,
        email: data.email,
        name: data.name,
        nip: data.nip || undefined,
        department: data.department || 'Teknik Mesin',
        avatarUrl: data.avatar_url || undefined,
      };
    } catch {
      return StorageService.getInstructor();
    }
  }

  // Public, minimal instructor directory used by the student course catalog.
  // The database view intentionally exposes only name, department, and avatar.
  static async getInstructorDirectory(): Promise<Record<string, PublicInstructorProfile>> {
    try {
      const neon = await getNeonBootstrapData();
      if (neon?.instructorDirectory && Object.keys(neon.instructorDirectory).length > 0) {
        return neon.instructorDirectory;
      }
    } catch {}
    if (!this.isLiveBackend() || !supabase) {
      const profile = StorageService.getInstructor();
      return profile?.id
        ? { [profile.id]: { id: profile.id, name: profile.name, department: profile.department, avatarUrl: profile.avatarUrl } }
        : {};
    }
    try {
      const { data, error } = await supabase
        .from('instructor_directory')
        .select('id, name, department, avatar_url');
      if (error || !data) return {};
      return Object.fromEntries(data.map((profile: any) => [profile.id, {
        id: profile.id,
        name: profile.name || 'Instruktur mata kuliah',
        department: profile.department || 'Program studi belum diisi',
        avatarUrl: profile.avatar_url || undefined,
      }]));
    } catch (error) {
      console.warn('Unable to load public instructor directory:', error);
      return {};
    }
  }

  // ====================================================================
  // COURSES
  // ====================================================================
  static async getCourses(instructorId?: string): Promise<Course[]> {
    try {
      const neon = await getNeonBootstrapData();
      if (neon?.courses && neon.courses.length > 0) {
        if (instructorId) {
          const filtered = neon.courses.filter((c: any) => c.instructorId === instructorId);
          if (filtered.length > 0) return filtered;
        }
        return neon.courses.filter((c: any) => c.status === 'PUBLISHED');
      }
    } catch (e) {
      console.warn('Neon getCourses fallback:', e);
    }
    if (!this.isLiveBackend()) {
      return StorageService.getCourses();
    }
    if (!supabase) throw new Error('Supabase belum tersedia; mata kuliah server tidak dapat dimuat.');
    try {
      // RLS is the authorization boundary. The optional instructor filter is
      // only a query scope, so callers cannot use it to read another owner's
      // private courses. Avoiding a second getUser() request here materially
      // shortens the refresh path after the session was already verified.
      const requestedInstructorId = instructorId?.trim();

      let query = supabase.from('courses').select(`
        *,
        course_sub_cpmk (*),
        rubric_criteria (*)
      `);
      if (requestedInstructorId) {
        query = query.eq('instructor_id', requestedInstructorId);
      } else {
        query = query.eq('status', 'PUBLISHED');
      }
      const { data, error } = await query;
      if (error) {
        console.error('Unable to load courses from Supabase:', error);
        throw error;
      }
      if (!data) return [];

      return data.map((c: any) => ({
        id: c.id,
        instructorId: c.instructor_id,
        name: c.name,
        code: c.code,
        academicYear: c.academic_year,
        semester: c.semester,
        slug: c.slug,
        description: c.description || '',
        department: c.department,
        status: c.status,
        createdAt: c.created_at,
        subCpmks: (c.course_sub_cpmk || []).map((sc: any) => ({
          id: sc.id,
          code: sc.code,
          description: sc.description,
          weightPercent: sc.weight_percent ? Number(sc.weight_percent) : undefined,
        })),
        qualityRubrics: (c.rubric_criteria || []).map((rc: any) => ({
          id: rc.id,
          subCpmkId: rc.sub_cpmk_id || undefined,
          name: rc.name,
          category: rc.category,
          description: rc.description || '',
        })),
        qualityComponents: Array.isArray(c.quality_components) ? c.quality_components : undefined,
      }));
    } catch (err) {
      // Never fall back to the shared local cache in live mode: it may belong to a different instructor account.
      console.error('Unable to load scoped courses from Supabase:', err);
      throw err;
    }
  }

  static async saveCourse(course: Course): Promise<Course> {
    if (!this.isLiveBackend()) {
      StorageService.saveCourses([
        ...StorageService.getCourses().filter(c => c.id !== course.id), course,
      ]);
      return course;
    }

    let savedCourse = course;
    // Legacy local IDs are not UUIDs. Deterministic IDs make failed saves retryable.
    const databaseId = async (id: string, kind: string): Promise<string> => {
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return id;
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(course.id + ':' + kind + ':' + id));
      const bytes = new Uint8Array(digest).slice(0, 16);
      bytes[6] = (bytes[6] & 15) | 128;
      bytes[8] = (bytes[8] & 63) | 128;
      const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
      return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
    };
    const subCpmks = await Promise.all(course.subCpmks.map(async s => ({ ...s, id: await databaseId(s.id, 'sub-cpmk') })));
    const subIds = new Map(course.subCpmks.map((s, i) => [s.id, subCpmks[i].id]));
    const qualityRubrics = await Promise.all(course.qualityRubrics.map(async r => ({
      ...r,
      id: await databaseId(r.id, 'rubric'),
      subCpmkId: r.subCpmkId ? subIds.get(r.subCpmkId) : undefined,
    })));
    savedCourse = { ...course, subCpmks, qualityRubrics };

    if (typeof window !== 'undefined') {
      await mutateNeon('save_course', { course: savedCourse });
      void this.ensureCourseDriveFolder(savedCourse.id, savedCourse.name, savedCourse.academicYear).catch(() => {});
    } else if (supabase) {
      const { error: courseError } = await supabase.from('courses').upsert({
        id: course.id,
        instructor_id: course.instructorId,
        name: course.name,
        code: course.code,
        academic_year: course.academicYear,
        semester: course.semester,
        slug: course.slug,
        description: course.description,
        department: course.department,
        status: course.status,
        quality_components: getCourseQualityComponents(course),
        updated_at: new Date().toISOString(),
      }).select('id').single();
      if (courseError) throw courseError;

      const { data: previousSubCpmks, error: subReadError } = await supabase.from('course_sub_cpmk').select('id').eq('course_id', course.id);
      if (subReadError) throw subReadError;
      const { data: previousRubrics, error: rubricReadError } = await supabase.from('rubric_criteria').select('id').eq('course_id', course.id);
      if (rubricReadError) throw rubricReadError;

      if (subCpmks.length) {
        const { error } = await supabase.from('course_sub_cpmk').upsert(subCpmks.map(s => ({
          id: s.id, course_id: course.id, code: s.code, description: s.description,
          weight_percent: s.weightPercent ?? null,
        })));
        if (error) throw error;
      }
      if (qualityRubrics.length) {
        const { error } = await supabase.from('rubric_criteria').upsert(qualityRubrics.map(r => ({
          id: r.id, course_id: course.id, sub_cpmk_id: r.subCpmkId ?? null,
          name: r.name, category: r.category, description: r.description,
        })));
        if (error) throw error;
      }

      // Prune only removed rows from this course, after every upsert succeeds.
      const removedRubrics = (previousRubrics || []).filter((r: any) => !qualityRubrics.some(current => current.id === r.id)).map((r: any) => r.id);
      if (removedRubrics.length) {
        const { error } = await supabase.from('rubric_criteria').delete().eq('course_id', course.id).in('id', removedRubrics);
        if (error) throw error;
      }
      const removedSubCpmks = (previousSubCpmks || []).filter((s: any) => !subCpmks.some(current => current.id === s.id)).map((s: any) => s.id);
      if (removedSubCpmks.length) {
        const { error } = await supabase.from('course_sub_cpmk').delete().eq('course_id', course.id).in('id', removedSubCpmks);
        if (error) throw error;
      }
    } else {
      throw new Error('Supabase belum tersedia; mata kuliah belum tersimpan.');
    }

    StorageService.saveCourses([
      ...StorageService.getCourses().filter(c => c.id !== savedCourse.id), savedCourse,
    ]);
    return savedCourse;
  }

  static async deleteCourse(courseId: string): Promise<void> {
    if (typeof window !== 'undefined') {
      await mutateNeon('delete_course', { id: courseId });
    } else if (this.isLiveBackend() && supabase) {
      const { error } = await supabase
        .from('courses')
        .delete()
        .eq('id', courseId);
      if (error) throw error;
    } else if (this.isLiveBackend() && !supabase) {
      throw new Error('Supabase belum tersedia; mata kuliah belum dihapus.');
    }

    StorageService.saveCourses(StorageService.getCourses().filter(course => course.id !== courseId));
  }

  // ====================================================================
  // MASTER STUDENTS
  // ====================================================================
  static async getStudents(): Promise<Student[]> {
    try {
      const neon = await getNeonBootstrapData();
      if (neon?.students && neon.students.length > 0) {
        return neon.students;
      }
    } catch (e) {
      console.warn('Neon getStudents fallback:', e);
    }
    if (!this.isLiveBackend() || !supabase) {
      return StorageService.getStudents();
    }
    try {
      const { data, error } = await supabase.from('students').select('*').order('nim', { ascending: true });
      if (error) {
        console.error('Unable to load students from Supabase:', error);
        throw error;
      }
      if (!data) return [];
      return data.map((s: any) => ({
        id: s.id,
        nim: s.nim,
        name: s.name,
        className: s.class_name,
        email: s.email || undefined,
        password: s.password_hash || undefined,
        hasCreatedPassword: Boolean(s.password_hash),
        createdAt: s.created_at,
      }));
    } catch (error) {
      console.error('Unable to load students from Supabase:', error);
      throw error;
    }
  }

  // NIM-based student authentication is handled by restricted database RPCs.
  // The RPCs return only the student's public identity and never expose the
  // stored password hash to the browser.
  static async studentAuthLookup(nim: string, courseSlug?: string, periodId?: string): Promise<{
    exists: boolean;
    isEnrolled: boolean;
    periodId?: string;
    courseSlug?: string;
    hasCreatedPassword: boolean;
    studyProgramName?: string;
    studyProgramCode?: string;
    student?: Student;
    message?: string;
  }> {
    try {
      const res = await fetch('/api/student-auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'lookup', nim, courseSlug, periodId }),
      });
      const result = await res.json().catch(() => null);
      if (result && typeof result.exists === 'boolean') {
        const rawStudent = result.student;
        return {
          exists: Boolean(result.exists),
          isEnrolled: Boolean(result.isEnrolled),
          periodId: result.periodId || undefined,
          courseSlug: result.courseSlug || undefined,
          hasCreatedPassword: Boolean(result.hasCreatedPassword),
          studyProgramName: result.studyProgramName || undefined,
          studyProgramCode: result.studyProgramCode || undefined,
          student: rawStudent ? {
            id: rawStudent.id,
            nim: rawStudent.nim,
            name: rawStudent.name,
            className: rawStudent.className ?? rawStudent.class_name ?? '',
            email: rawStudent.email || undefined,
            createdAt: rawStudent.createdAt || new Date().toISOString(),
          } : undefined,
          message: result.message || undefined,
        };
      } else if (result && (result.message || result.error)) {
        return {
          exists: false,
          isEnrolled: false,
          hasCreatedPassword: false,
          message: result.message || result.error,
        };
      }
    } catch (neonErr: any) {
      console.warn('Neon student-auth lookup error:', neonErr);
      return {
        exists: false,
        isEnrolled: false,
        hasCreatedPassword: false,
        message: 'Tidak dapat terhubung ke database Neon. Pastikan server dev ("npm run dev") aktif atau periksa koneksi.',
      };
    }

    return {
      exists: false,
      isEnrolled: false,
      hasCreatedPassword: false,
      message: 'Data mahasiswa belum dapat diverifikasi ke server.',
    };
  }

  static async studentAuthSetPassword(nim: string, password: string, courseSlug: string, periodId: string): Promise<{
    success: boolean;
    message: string;
    periodId?: string;
    sessionToken?: string;
    student?: Student;
  }> {
    try {
      const res = await fetch('/api/student-auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'set_password', nim, password, courseSlug, periodId }),
      });
      const result = await res.json().catch(() => null);
      if (result && typeof result.success === 'boolean') {
        const rawStudent = result.student;
        return {
          success: Boolean(result.success),
          message: result.message || (result.success ? 'Password berhasil disimpan.' : 'Password gagal disimpan.'),
          periodId: result.periodId || undefined,
          sessionToken: result.sessionToken || undefined,
          student: rawStudent ? {
            id: rawStudent.id,
            nim: rawStudent.nim,
            name: rawStudent.name,
            className: rawStudent.className ?? rawStudent.class_name ?? '',
            email: rawStudent.email || undefined,
            createdAt: rawStudent.createdAt || new Date().toISOString(),
          } : undefined,
        };
      }
      return { success: false, message: result?.message || 'Password gagal disimpan ke database Neon.' };
    } catch (neonErr: any) {
      console.warn('Neon studentAuthSetPassword error:', neonErr);
      return { success: false, message: 'Tidak dapat terhubung ke server database Neon.' };
    }
  }

  static async resetStudentPassword(studentId: string): Promise<string> {
    try {
      const res = await fetch('/api/student-auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'issue_reset_token', studentId }),
      });
      const data = await res.json().catch(() => null);
      if (data?.token) return data.token;
      if (data?.message) throw new Error(data.message);
    } catch (e: any) {
      if (e?.message) throw e;
    }
    throw new Error('Server database Neon belum dapat menerbitkan token reset.');
  }

  static async resetStudentPasswordWithToken(params: {
    nim: string;
    token: string;
    password: string;
    courseSlug?: string;
    periodId?: string;
  }): Promise<{ success: boolean; message?: string }> {
    try {
      const res = await fetch('/api/student-auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'reset_password_with_token', ...params }),
      });
      const data = await res.json().catch(() => null);
      if (data && typeof data.success === 'boolean') return data;
      return { success: false, message: data?.message || 'Password belum dapat direset.' };
    } catch (e: any) {
      return { success: false, message: e?.message || 'Gagal menghubungi server database Neon.' };
    }
  }

  static async studentAuthLogin(nim: string, password: string, courseSlug: string, periodId: string): Promise<{
    success: boolean;
    message: string;
    periodId?: string;
    sessionToken?: string;
    student?: Student;
  }> {
    try {
      const res = await fetch('/api/student-auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'login', nim, password, courseSlug, periodId }),
      });
      const result = await res.json().catch(() => null);
      if (result && typeof result.success === 'boolean') {
        const rawStudent = result.student;
        return {
          success: Boolean(result.success),
          message: result.message || (result.success ? 'Login berhasil.' : 'Login gagal.'),
          periodId: result.periodId || undefined,
          sessionToken: result.sessionToken || undefined,
          student: rawStudent ? {
            id: rawStudent.id,
            nim: rawStudent.nim,
            name: rawStudent.name,
            className: rawStudent.className ?? rawStudent.class_name ?? '',
            email: rawStudent.email || undefined,
            createdAt: rawStudent.createdAt || new Date().toISOString(),
          } : undefined,
        };
      }
      return { success: false, message: result?.message || 'Login gagal.' };
    } catch (neonErr) {
      console.warn('Neon studentAuthLogin error:', neonErr);
      return { success: false, message: 'Tidak dapat terhubung ke server database Neon.' };
    }
  }

  static async studentCreatePeriodSession(sessionToken: string, courseSlug: string, periodId: string): Promise<string> {
    const cleanToken = normalizeSessionTokenValue(sessionToken);
    let neonSessionError: Error | null = null;
    try {
      const res = await fetch('/api/student-auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'create_period_session', sessionToken: cleanToken, courseSlug, periodId }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || data?.success === false) {
        neonSessionError = new Error(data?.message || 'Sesi mahasiswa belum terverifikasi atau mata kuliah/periode tidak terdaftar.');
      } else {
        const nextToken = normalizeSessionTokenValue(data?.sessionToken);
        if (nextToken) return nextToken;
      }
    } catch (neonErr) {
      console.warn('Neon studentCreatePeriodSession error:', neonErr);
    }
    if (neonSessionError) {
      throw neonSessionError;
    }
    // Fallback to student_create_period_session RPC if mock client is present in tests
    if (supabase) {
      const { data } = await (supabase as any).rpc('student_create_period_session', {
        p_session_token: cleanToken,
        p_course_slug: courseSlug,
        p_period_id: periodId,
      });
      if (data?.success === false) {
        throw new Error(data?.message || 'Sesi mahasiswa belum terverifikasi atau mata kuliah/periode tidak terdaftar.');
      }
      const fallbackToken = normalizeSessionTokenValue(data?.sessionToken);
      if (fallbackToken) return fallbackToken;
    }
    return cleanToken;
  }

  static async studentRestoreSessionProfile(sessionToken: string): Promise<Student | null> {
    const cleanToken = normalizeSessionTokenValue(sessionToken);
    if (!cleanToken) return null;
    try {
      const res = await fetch('/api/student-auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'restore_session', sessionToken: cleanToken }),
      });
      const data = await res.json().catch(() => null);
      const rawStudent = data?.student;
      if (data?.success && rawStudent?.id && rawStudent?.nim) {
        return {
          id: rawStudent.id,
          nim: rawStudent.nim,
          name: rawStudent.name || '',
          className: rawStudent.className ?? rawStudent.class_name ?? '',
          email: rawStudent.email || undefined,
          hasCreatedPassword: true,
          createdAt: rawStudent.createdAt || rawStudent.created_at || new Date().toISOString(),
        };
      }
    } catch (neonErr) {
      console.warn('Neon studentRestoreSessionProfile error:', neonErr);
    }
    return null;
  }

  static async saveStudent(student: Student, instructorId?: string): Promise<void> {
    if (typeof window !== 'undefined') {
      await mutateNeon('save_student', { student, instructorId });
    } else if (this.isLiveBackend() && supabase && instructorId) {
      const { error } = await supabase.from('students').upsert({
          id: student.id,
          instructor_id: instructorId,
          nim: student.nim,
          name: student.name,
          class_name: student.className,
          email: student.email,
          password_hash: student.password,
          updated_at: new Date().toISOString(),
        }).select('id').single();
      if (error) throw error;
    } else if (this.isLiveBackend() && (!supabase || !instructorId)) {
      throw new Error('Sesi instruktur belum siap; mahasiswa belum tersimpan.');
    }
    const list = StorageService.getStudents().filter((s) => s.id !== student.id);
    StorageService.saveStudents([...list, student]);
  }

  static async deleteStudent(studentId: string): Promise<void> {
    if (typeof window !== 'undefined') {
      await mutateNeon('delete_student', { id: studentId });
    } else if (this.isLiveBackend() && supabase) {
      const { error } = await supabase.from('students').delete().eq('id', studentId);
      if (error) throw error;
    } else if (this.isLiveBackend() && !supabase) {
      throw new Error('Supabase belum tersedia; mahasiswa belum dihapus.');
    }
    const students = StorageService.getStudents().filter(student => student.id !== studentId);
    StorageService.saveStudents(students);
  }

  // ====================================================================
  // PRACTICE PERIODS
  // ====================================================================
  static async getPeriods(courseId?: string): Promise<PracticePeriod[]> {
    try {
      const neon = await getNeonBootstrapData();
      if (neon?.periods && neon.periods.length > 0) {
        if (courseId) {
          return neon.periods.filter((p: any) => p.courseId === courseId);
        }
        return neon.periods;
      }
    } catch (e) {
      console.warn('Neon getPeriods fallback:', e);
    }
    if (!this.isLiveBackend()) {
      return StorageService.getPeriods();
    }
    if (!supabase) throw new Error('Supabase belum tersedia; periode server tidak dapat dimuat.');
    try {
      let query = supabase.from('practice_periods').select('*').order('period_number', { ascending: true });
      if (courseId) {
        query = query.eq('course_id', courseId);
      }
      const { data, error } = await query;
      if (error) {
        console.error('Unable to load periods from Supabase:', error);
        throw error;
      }
      if (!data) return [];
      return data.map((p: any) => ({
        id: p.id,
        courseId: p.course_id,
        name: p.name,
        periodNumber: p.period_number,
        startDate: p.start_date,
        endDate: p.end_date,
        status: p.status,
        finalProjectDriveUrl: p.final_project_drive_url || undefined,
        finalProjectDescription: p.final_project_description || undefined,
        finalProjectEnabled: p.final_project_enabled === true,
        createdAt: p.created_at,
      }));
    } catch (error) {
      console.error('Unable to load periods from Supabase:', error);
      throw error;
    }
  }

  static async deletePeriod(periodId: string): Promise<void> {
    if (typeof window !== 'undefined') {
      await mutateNeon('delete_period', { id: periodId });
    } else if (this.isLiveBackend() && supabase) {
      const { error } = await supabase.from('practice_periods').delete().eq('id', periodId);
      if (error) throw error;
    } else if (this.isLiveBackend() && !supabase) {
      throw new Error('Supabase belum tersedia; periode belum dihapus.');
    }
    StorageService.savePeriods(StorageService.getPeriods().filter(period => period.id !== periodId));
  }

  static async savePeriod(period: PracticePeriod): Promise<void> {
    if (typeof window !== 'undefined') {
      await mutateNeon('save_period', { period });
      const currentCourse = StorageService.getCourses().find(c => c.id === period.courseId);
      if (currentCourse) {
        void this.ensurePeriodDriveFolder(currentCourse.id, currentCourse.name, period.id, period.name).catch(() => {});
      }
    } else if (this.isLiveBackend() && supabase) {
      try {
        const { error } = await supabase.from('practice_periods').upsert({
          id: period.id,
          course_id: period.courseId,
          name: period.name,
          period_number: period.periodNumber,
          start_date: period.startDate,
          end_date: period.endDate,
          status: period.status,
          final_project_drive_url: period.finalProjectDriveUrl,
          final_project_description: period.finalProjectDescription || null,
          final_project_enabled: period.finalProjectEnabled === true,
          updated_at: new Date().toISOString(),
        });
        if (error) throw error;
      } catch (err) {
        console.error('Error syncing period to Supabase:', err);
        throw err;
      }
    } else if (this.isLiveBackend() && !supabase) {
      throw new Error('Supabase belum tersedia; periode belum tersimpan.');
    }
    const periods = StorageService.getPeriods().filter((p) => p.id !== period.id);
    StorageService.savePeriods([...periods, period]);
  }

  static async savePeriodsBulk(periodsList: PracticePeriod[]): Promise<void> {
    if (periodsList.length === 0) return;
    if (typeof window !== 'undefined') {
      await mutateNeon('save_periods_bulk', { periods: periodsList });
      const courses = StorageService.getCourses();
      for (const p of periodsList) {
        if (!p.finalProjectDriveUrl) {
          const currentCourse = courses.find(c => c.id === p.courseId);
          if (currentCourse) {
            void this.ensurePeriodDriveFolder(currentCourse.id, currentCourse.name, p.id, p.name).catch(() => {});
          }
        }
      }
    } else if (this.isLiveBackend() && supabase) {
      try {
        const rows = periodsList.map((p) => ({
          id: p.id,
          course_id: p.courseId,
          name: p.name,
          period_number: p.periodNumber,
          start_date: p.startDate,
          end_date: p.endDate,
          status: p.status,
          final_project_drive_url: p.finalProjectDriveUrl,
          final_project_description: p.finalProjectDescription || null,
          final_project_enabled: p.finalProjectEnabled === true,
          updated_at: new Date().toISOString(),
        }));
        const { error } = await supabase.from('practice_periods').upsert(rows);
        if (error) throw error;
      } catch (err) {
        console.error('Error batch syncing periods to Supabase:', err);
        throw err;
      }
    } else if (this.isLiveBackend() && !supabase) {
      throw new Error('Supabase belum tersedia; perubahan periode belum tersimpan.');
    }
    StorageService.savePeriods(periodsList);
  }

  static async saveFinalProject(participant: PracticeParticipant): Promise<void> {
    if (typeof window !== 'undefined') {
      await mutateNeon('save_participant', { participant });
    } else if (this.isLiveBackend() && supabase) {
      const {error} = await supabase.from('practice_participants').update({
        final_project_confirmed: participant.finalProjectConfirmed, final_project_submitted_at: participant.finalProjectSubmittedAt,
        final_project_url: participant.finalProjectUrl, final_project_review_status: participant.finalProjectReviewStatus,
        final_project_feedback: participant.finalProjectFeedback || null, progress_status: participant.progressStatus,
      }).eq('id', participant.id).select('id').single();
      if (error) throw new Error(`Proyek belum tersimpan: ${error.message}`);
    } else if (this.isLiveBackend() && !supabase) {
      throw new Error('Supabase belum tersedia; proyek belum tersimpan.');
    }
    StorageService.saveParticipants(StorageService.getParticipants().map(p => p.id === participant.id ? participant : p));
  }

  static async saveParticipant(participant: PracticeParticipant): Promise<void> {
    if (typeof window !== 'undefined') {
      await mutateNeon('save_participant', { participant });
    } else if (this.isLiveBackend() && supabase) {
      const { error } = await supabase.from('practice_participants').upsert({
        id: participant.id,
        period_id: participant.periodId,
        student_id: participant.studentId,
        enrolled_at: participant.enrolledAt,
        progress_status: participant.progressStatus,
        final_project_submitted_at: participant.finalProjectSubmittedAt || null,
        final_project_confirmed: participant.finalProjectConfirmed,
      }, { onConflict: 'period_id,student_id' });
      if (error) throw error;
    } else if (this.isLiveBackend() && !supabase) {
      throw new Error('Supabase belum tersedia; peserta belum tersimpan.');
    }

    const stored = StorageService.getParticipants().filter(item => item.id !== participant.id && !(item.periodId === participant.periodId && item.studentId === participant.studentId));
    StorageService.saveParticipants([...stored, participant]);
  }

  static async deleteParticipant(participantId: string): Promise<void> {
    if (typeof window !== 'undefined') {
      await mutateNeon('delete_participant', { id: participantId });
    } else if (this.isLiveBackend() && supabase) {
      const { error } = await supabase.from('practice_participants').delete().eq('id', participantId);
      if (error) throw error;
    } else if (this.isLiveBackend() && !supabase) {
      throw new Error('Supabase belum tersedia; peserta belum dihapus.');
    }
    StorageService.saveParticipants(StorageService.getParticipants().filter(item => item.id !== participantId));
  }

  static async deleteAttendanceRecord(periodId: string, studentId: string): Promise<void> {
    if (typeof window !== 'undefined') {
      await mutateNeon('delete_attendance', { periodId, studentId });
    } else if (this.isLiveBackend() && supabase) {
      const { error } = await supabase.from('attendance_records')
        .delete()
        .eq('period_id', periodId)
        .eq('student_id', studentId);
      if (error) throw error;
    }
    StorageService.saveAttendance(StorageService.getAttendance().filter(
      record => !(record.periodId === periodId && record.studentId === studentId)
    ));
  }

  // ====================================================================
  // PRACTICE PARTICIPANTS
  // ====================================================================
  static async getParticipants(periodId?: string): Promise<PracticeParticipant[]> {
    try {
      const neon = await getNeonBootstrapData();
      if (neon?.participants && neon.participants.length > 0) {
        if (periodId) {
          return neon.participants.filter((p: any) => p.periodId === periodId);
        }
        return neon.participants;
      }
    } catch (e) {
      console.warn('Neon getParticipants fallback:', e);
    }
    if (!this.isLiveBackend() || !supabase) {
      return StorageService.getParticipants();
    }

    const mapParticipant = (p: any, includeStudent = true): PracticeParticipant => ({
      id: p.id,
      periodId: p.period_id,
      studentId: p.student_id,
      student: includeStudent ? {
        id: p.students?.id || p.student_id,
        nim: p.students?.nim || '',
        name: p.students?.name || '',
        className: p.students?.class_name || '',
        email: p.students?.email || undefined,
        password: p.students?.password_hash || undefined,
        hasCreatedPassword: Boolean(p.students?.password_hash),
        createdAt: p.students?.created_at || new Date().toISOString(),
      } : {
        id: p.student_id,
        nim: '',
        name: '',
        className: '',
        createdAt: new Date().toISOString(),
      },
      enrolledAt: p.enrolled_at || new Date().toISOString(),
      progressStatus: p.progress_status || 'NOT_STARTED',
      finalProjectSubmittedAt: p.final_project_submitted_at || undefined,
      finalProjectConfirmed: p.final_project_confirmed || false,
      finalProjectUrl: p.final_project_url || undefined,
      finalProjectReviewStatus: p.final_project_review_status || undefined,
      finalProjectFeedback: p.final_project_feedback || undefined,
    });
    // An instructor may sign in after testing the student portal in the same
    // browser. In that case a persisted student token must not narrow the
    // instructor's participant list to that one student's enrollments.
    const authUser = await getCurrentAuthUser();
    const studentSession = StorageService.getStudentSession();
    const hasStudentServerSession = Boolean(studentSession?.sessionToken);

    try {
      if (!authUser && studentSession?.sessionToken) {
        // Student enrollment is fetched through a database function that
        // validates this bearer token and returns only this student's
        // published enrollments, including periods available for switching.
        // This keeps first-login/incognito catalog access server-authoritative
        // without exposing participant rows through client-side fallbacks.
        const { data, error } = await supabase.rpc('student_list_course_enrollments', {
          p_session_token: studentSession.sessionToken,
        });
        if (error) throw error;
        return (data || [])
          .filter((participant: any) => !periodId || participant.period_id === periodId)
          .map((participant: any) => mapParticipant(participant, false));
      }

      let query = supabase.from('practice_participants').select('*, students(*)');
      if (periodId) query = query.eq('period_id', periodId);
      const { data, error } = await query;
      if (!error && data && data.length > 0) return data.map((p: any) => mapParticipant(p));

      // Resolve the auth role only when the direct query was empty or failed.
      // The normal catalog path therefore avoids a second Auth request.
      // An authenticated instructor must never receive the anonymous minimal
      // enrollment view as a silent fallback. That view has no student names
      // and can make a valid instructor query look partially empty.
      if (authUser) {
        if (error) {
          console.error('Unable to load participants from Supabase:', error);
          throw error;
        }
        return [];
      }

      // Student sessions use the public anon key. Fall back to the minimal
      // enrollment view so they can see only their registered course IDs.
      let publicQuery = supabase.from('student_course_enrollments').select('id, period_id, student_id');
      if (periodId) publicQuery = publicQuery.eq('period_id', periodId);
      const { data: publicData, error: publicError } = await publicQuery;
      if (publicError || !publicData) {
        if (error) console.error('Error loading participants from Supabase:', error);
        if (hasStudentServerSession && publicError) throw publicError;
        return [];
      }
      return publicData.map((p: any) => mapParticipant(p, false));
    } catch (error) {
      console.error('Error loading participants from Supabase:', error);
      if (hasStudentServerSession) throw error;
      if (await getCurrentAuthUser()) throw error;
      return [];
    }
  }

  // ====================================================================
  // LEARNING UNITS & MATERIALS
  // ====================================================================
  private static async syncNormalizedQuizzes(materials: LearningMaterial[]): Promise<void> {
    if (!supabase) return;
    const quizMaterials = materials.filter(material => material.type === 'QUIZ' && material.quiz);
    const nonQuizMaterialIds = materials.filter(material => material.type !== 'QUIZ').map(material => material.id);

    if (nonQuizMaterialIds.length) {
      const { error } = await supabase.from('quiz_definitions').delete().in('material_id', nonQuizMaterialIds);
      if (error && !isMissingQuizArchitecture(error)) throw error;
    }

    for (const material of quizMaterials) {
      const quiz = material.quiz!;
      const quizId = await databaseId(material.id, 'quiz-definition');
      const { error: quizError } = await supabase.from('quiz_definitions').upsert({
        id: quizId,
        material_id: material.id,
        description: quiz.description || null,
        shuffle_questions: Boolean(quiz.shuffleQuestions),
        pass_score: Math.min(100, Math.max(0, Number(quiz.passScore ?? 70))),
        max_attempts: Math.max(0, Number(quiz.maxAttempts ?? 0)),
        updated_at: new Date().toISOString(),
      });
      if (quizError) throw quizError;

      const { data: existingQuestions, error: existingQuestionError } = await supabase
        .from('quiz_questions').select('id').eq('quiz_id', quizId);
      if (existingQuestionError) throw existingQuestionError;
      const existingQuestionIds = (existingQuestions || []).map((question: any) => question.id);
      if (existingQuestionIds.length) {
        const { error: optionDeleteError } = await supabase.from('quiz_options').delete().in('question_id', existingQuestionIds);
        if (optionDeleteError) throw optionDeleteError;
        const { error: questionDeleteError } = await supabase.from('quiz_questions').delete().in('id', existingQuestionIds);
        if (questionDeleteError) throw questionDeleteError;
      }

      for (let questionIndex = 0; questionIndex < quiz.questions.length; questionIndex += 1) {
        const question = quiz.questions[questionIndex];
        const questionId = await databaseId(question.id, `quiz-question:${material.id}`);
        const imageUrl = question.imageUrl
          ? await uploadQuizImage(question.imageUrl, material.id, questionId)
          : undefined;
        const optionRows = await Promise.all(question.options.map(async (option, optionIndex) => ({
          id: await databaseId(option.id, `quiz-option:${questionId}`),
          question_id: questionId,
          option_text: option.text,
          position: optionIndex,
        })));
        const correctOption = optionRows[question.options.findIndex(option => option.id === question.correctOptionId)];
        const { error: questionInsertError } = await supabase.from('quiz_questions').insert({
          id: questionId,
          quiz_id: quizId,
          prompt: question.prompt,
          image_url: imageUrl || null,
          explanation: question.explanation || null,
          position: questionIndex,
          // Options are inserted immediately after the question; set the
          // foreign key in a second update so the insert is not circular.
          correct_option_id: null,
        });
        if (questionInsertError) throw questionInsertError;
        if (optionRows.length) {
          const { error: optionInsertError } = await supabase.from('quiz_options').insert(optionRows);
          if (optionInsertError) throw optionInsertError;
        }
        if (correctOption?.id) {
          const { error: correctOptionError } = await supabase.from('quiz_questions')
            .update({ correct_option_id: correctOption.id })
            .eq('id', questionId);
          if (correctOptionError) throw correctOptionError;
        }
      }
    }
  }

  static async getLearningUnits(periodId?: string): Promise<LearningUnit[]> {
    try {
      const neon = await getNeonBootstrapData();
      if (Array.isArray(neon?.learningUnits)) {
        if (periodId) {
          return neon.learningUnits.filter((u: any) => u.periodId === periodId);
        }
        return neon.learningUnits;
      }
    } catch (e) {
      console.warn('Neon getLearningUnits fallback:', e);
    }
    if (!this.isLiveBackend() || !supabase) {
      return StorageService.getLearningUnits();
    }
    try {
      // Load the three resources separately. Embedded PostgREST relations can
      // be stale while a migration is being applied and would otherwise make
      // the whole unit query fail, hiding assignments after a refresh.
      let query = supabase
        .from('learning_units')
        .select('*')
        .order('unit_number', { ascending: true });
      if (periodId) {
        query = query.eq('period_id', periodId);
      }
      const { data, error } = await query;
      if (error) throw error;
      if (!data) return [];

      const unitIds = data.map((unit: any) => unit.id).filter(Boolean);
      const [materialsResult, assignmentsResult] = unitIds.length
        ? await Promise.all([
            supabase.from('learning_materials').select('*').in('unit_id', unitIds),
            supabase.from('assignments').select('*').in('unit_id', unitIds),
          ])
        : [{ data: [], error: null }, { data: [], error: null }];
      if (materialsResult.error) throw materialsResult.error;
      if (assignmentsResult.error) throw assignmentsResult.error;
      const materialsByUnit = new Map<string, any[]>();
      (materialsResult.data || []).forEach((material: any) => {
        const list = materialsByUnit.get(material.unit_id) || [];
        list.push(material);
        materialsByUnit.set(material.unit_id, list);
      });
      const assignmentsByUnit = new Map<string, any[]>();
      (assignmentsResult.data || []).forEach((assignment: any) => {
        const list = assignmentsByUnit.get(assignment.unit_id) || [];
        list.push(assignment);
        assignmentsByUnit.set(assignment.unit_id, list);
      });

      // New quiz records are normalized. If the migration has not been
      // applied yet, or when loading a student view without the answer key,
      // retain the legacy JSON path below.
      const normalizedQuizByMaterial = new Map<string, QuizDefinition>();
      const quizMaterialIds = (materialsResult.data || [])
        .filter((material: any) => material.type === 'QUIZ')
        .map((material: any) => material.id);
      const quizDefinitionResult = quizMaterialIds.length
        ? await supabase.from('quiz_definitions').select('*').in('material_id', quizMaterialIds)
        : { data: [], error: null };
      if (!quizDefinitionResult.error && (quizDefinitionResult.data || []).length) {
        const quizIds = (quizDefinitionResult.data || []).map((quiz: any) => quiz.id);
        let questionResult: any = await supabase.from('quiz_questions')
          .select('id, quiz_id, prompt, image_url, explanation, position, correct_option_id')
          .in('quiz_id', quizIds);
        if (questionResult.error) {
          questionResult = await supabase.from('quiz_questions_public')
            .select('id, quiz_id, prompt, image_url, explanation, position')
            .in('quiz_id', quizIds);
        }
        const optionResult = await supabase.from('quiz_options')
          .select('id, question_id, option_text, position')
          .in('question_id', (questionResult.data || []).map((question: any) => question.id));
        if (!questionResult.error && !optionResult.error) {
          const optionsByQuestion = new Map<string, any[]>();
          (optionResult.data || []).forEach((option: any) => {
            const list = optionsByQuestion.get(option.question_id) || [];
            list.push(option);
            optionsByQuestion.set(option.question_id, list);
          });
          const questionsByQuiz = new Map<string, any[]>();
          (questionResult.data || []).forEach((question: any) => {
            const list = questionsByQuiz.get(question.quiz_id) || [];
            list.push(question);
            questionsByQuiz.set(question.quiz_id, list);
          });
          (quizDefinitionResult.data || []).forEach((quiz: any) => {
            normalizedQuizByMaterial.set(quiz.material_id, {
              description: quiz.description || undefined,
              shuffleQuestions: Boolean(quiz.shuffle_questions),
              passScore: Number(quiz.pass_score ?? 70),
              maxAttempts: Number(quiz.max_attempts ?? 0),
              questions: (questionsByQuiz.get(quiz.id) || [])
                .sort((a: any, b: any) => Number(a.position || 0) - Number(b.position || 0))
                .map((question: any) => mapQuizQuestion(question, optionsByQuestion)),
            });
          });
        }
      }

      // Older databases may not have the unit countdown columns yet. Preserve
      // the last locally saved unit gate while the rest of the unit remains
      // authoritative from Supabase.
      const cachedUnitCountdown = new Map(
        StorageService.getLearningUnits().map(item => [item.id, {
          countdownEnabled: item.countdownEnabled,
          countdownMinutes: item.countdownMinutes,
          countdownStartedAt: item.countdownStartedAt,
        }])
      );

      const mappedUnits: LearningUnit[] = data.map((u: any) => ({
        id: u.id,
        periodId: u.period_id,
        unitNumber: u.unit_number,
        title: u.title,
        description: u.description || '',
        countdownEnabled: u.countdown_enabled == null
          ? cachedUnitCountdown.get(u.id)?.countdownEnabled
          : Boolean(u.countdown_enabled),
        countdownMinutes: u.countdown_minutes == null
          ? cachedUnitCountdown.get(u.id)?.countdownMinutes
          : (Number(u.countdown_minutes) || undefined),
        countdownStartedAt: u.countdown_started_at == null
          ? cachedUnitCountdown.get(u.id)?.countdownStartedAt
          : u.countdown_started_at,
        materials: [...(materialsByUnit.get(u.id) || [])]
          .sort((a: any, b: any) => {
            const aTime = Date.parse(a.created_at || '') || 0;
            const bTime = Date.parse(b.created_at || '') || 0;
            return aTime - bTime;
          })
          .filter((m: any) => !/dummy\.pdf/i.test(m.content_url || ''))
          .map((m: any) => ({
          id: m.id,
          unitId: m.unit_id,
          title: m.title,
          type: m.type,
          contentUrl: m.content_url || undefined,
          contentText: m.type === 'QUIZ'
            ? (normalizedQuizByMaterial.get(m.id)?.description || undefined)
            : (m.content_text || undefined),
          quiz: normalizedQuizByMaterial.get(m.id),
          fileSize: m.file_size || undefined,
          countdownEnabled: Boolean(m.countdown_enabled),
          countdownMinutes: Number(m.countdown_minutes) || undefined,
          countdownStartedAt: m.countdown_started_at || undefined,
          })),
        assignments: (assignmentsByUnit.get(u.id) || [])
          .sort((a: any, b: any) => {
            const aTime = Date.parse(a.created_at || '') || 0;
            const bTime = Date.parse(b.created_at || '') || 0;
            return aTime - bTime;
          })
          .map(mapAssignmentRow),
        // Keep the first assignment available to older UI/cache consumers.
        assignment: assignmentsByUnit.get(u.id)?.[0] ? mapAssignmentRow(assignmentsByUnit.get(u.id)![0]) : undefined,
      }));
      const normalizedUnits = normalizeLearningUnitNumbers(mappedUnits);
      const renumberedUnits = normalizedUnits.filter((unit, index) => (
        unit.unitNumber !== mappedUnits[index].unitNumber
      ));
      const backend = supabase;

      // Repair duplicate or gapped numbers left by older data while keeping
      // the visible order and persisted order in sync after a refresh.
      if (renumberedUnits.length && backend) {
        const results = await Promise.all(renumberedUnits.map(async unit => (
          backend
            .from('learning_units')
            .update({ unit_number: unit.unitNumber })
            .eq('id', unit.id)
        )));
        const failedRepair = results.find(result => result.error);
        if (failedRepair?.error) {
          console.warn('Unable to repair learning unit numbering:', failedRepair.error);
        }
      }

      return normalizedUnits;
    } catch (error) {
      console.error('Unable to load learning units and assignments from Supabase:', error);
      // Keep an instructor's just-saved work visible during a transient
      // Supabase/Data API failure. A successful Supabase response always wins;
      // this fallback only prevents an empty screen while the request retries.
      const cached = StorageService.getLearningUnits();
      return periodId ? cached.filter(unit => unit.periodId === periodId) : cached;
    }
  }

  /** Persist a unit and its related materials/assignment for instructor edits. */
  static async saveLearningUnit(unit: LearningUnit): Promise<LearningUnit> {
    const unitId = await databaseId(unit.id, 'learning-unit');
    const savedMaterials = await Promise.all(unit.materials.map(async (material, index) => ({
      ...material,
      id: await databaseId(material.id, `learning-material:${unit.id}`),
      unitId,
      // Reuse the existing timestamp column as the persisted display order.
      // The list is rewritten in its current order whenever the unit is saved.
      createdAt: new Date(Date.now() + index).toISOString(),
    })));
    const savedAssignments = await Promise.all(getUnitAssignments(unit).map(async assignment => ({
      ...assignment,
      id: await databaseId(assignment.id, `assignment:${unit.id}`),
      unitId,
      periodId: unit.periodId,
      deadline: normalizeDeadline(assignment.deadline),
    })));
    const savedUnit = { ...unit, id: unitId, materials: savedMaterials, assignments: savedAssignments, assignment: savedAssignments[0] };

    if (typeof window !== 'undefined') {
      await mutateNeon('save_learning_unit', { unit: savedUnit });
      const units = StorageService.getLearningUnits().filter(existing => existing.id !== unit.id && existing.id !== unitId);
      StorageService.saveLearningUnits([...units, savedUnit]);
      return savedUnit;
    } else if (this.isLiveBackend() && supabase) {
      if (savedMaterials.some(material => material.type === 'QUIZ' && material.quiz)) {
        const { error: quizArchitectureError } = await supabase.from('quiz_definitions').select('id').limit(1);
        if (quizArchitectureError) {
          if (isMissingQuizArchitecture(quizArchitectureError)) {
            throw new Error('Kuis belum dapat disimpan dengan aman. Aktifkan migrasi quiz_architecture di Supabase terlebih dahulu.');
          }
          throw quizArchitectureError;
        }
      }
      const usesUnitCountdown = unit.countdownEnabled !== undefined
        || unit.countdownMinutes !== undefined
        || unit.countdownStartedAt !== undefined;
      const unitPayload = {
        id: unitId,
        period_id: unit.periodId,
        unit_number: unit.unitNumber,
        title: unit.title,
        description: unit.description || '',
        countdown_enabled: Boolean(unit.countdownEnabled),
        countdown_minutes: unit.countdownEnabled ? Math.max(1, Number(unit.countdownMinutes) || 1) : 0,
        countdown_started_at: unit.countdownEnabled ? (unit.countdownStartedAt || new Date().toISOString()) : null,
      };
      let { error: unitError } = await supabase.from('learning_units').upsert(unitPayload);
      // Keep older databases usable until the unit countdown migration is applied.
      if (unitError && /countdown_|column .* does not exist/i.test(unitError.message || '')) {
        if (usesUnitCountdown) {
          throw new Error('Countdown unit belum tersinkron: kolom countdown belum tersedia di Supabase. Terapkan migrasi 0006_unit_countdown.sql terlebih dahulu.');
        }
        const legacyUnitPayload = { ...unitPayload };
        delete (legacyUnitPayload as any).countdown_enabled;
        delete (legacyUnitPayload as any).countdown_minutes;
        delete (legacyUnitPayload as any).countdown_started_at;
        ({ error: unitError } = await supabase.from('learning_units').upsert(legacyUnitPayload));
      }
      if (unitError) throw unitError;

      const verifyUnitFields = usesUnitCountdown
        ? 'id, title, description, countdown_enabled, countdown_minutes, countdown_started_at'
        : 'id, title, description';
      const { data: persistedUnit, error: verifyUnitError } = await supabase
        .from('learning_units')
        .select(verifyUnitFields)
        .eq('id', unitId)
        .maybeSingle();
      if (verifyUnitError) throw verifyUnitError;
      if (!persistedUnit) throw new Error('Unit berhasil disimpan tetapi tidak ditemukan saat verifikasi ulang Supabase.');
      if (usesUnitCountdown && Boolean((persistedUnit as any).countdown_enabled) !== Boolean(unit.countdownEnabled)) {
        throw new Error('Countdown unit gagal diverifikasi setelah disimpan ke Supabase.');
      }

      const materialRows = savedMaterials.map(material => ({
        id: material.id,
        unit_id: unitId,
        title: material.title,
        type: material.type,
        content_url: material.contentUrl || null,
        content_text: serializeMaterialContent(material),
        file_size: material.fileSize || null,
        created_at: material.createdAt,
        countdown_enabled: Boolean(material.countdownEnabled),
        countdown_minutes: material.countdownEnabled ? Math.max(1, Number(material.countdownMinutes) || 1) : 0,
        countdown_started_at: material.countdownEnabled ? (material.countdownStartedAt || new Date().toISOString()) : null,
      }));
      const { data: existingMaterials, error: materialReadError } = await supabase
        .from('learning_materials').select('id').eq('unit_id', unitId);
      if (materialReadError) throw materialReadError;
      const retainedMaterialIds = new Set(materialRows.map(material => material.id));
      const removedMaterialIds = (existingMaterials || []).map((material: any) => material.id)
        .filter((id: string) => !retainedMaterialIds.has(id));
      if (removedMaterialIds.length) {
        const { error } = await supabase.from('learning_materials').delete().in('id', removedMaterialIds);
        if (error) throw error;
      }
      if (materialRows.length) {
        let { error } = await supabase.from('learning_materials').upsert(materialRows);
        // Keep existing deployments usable until the countdown migration is applied.
        if (error && /countdown_|column .* does not exist/i.test(error.message || '')) {
          const legacyRows = materialRows.map(({ countdown_enabled, countdown_minutes, countdown_started_at, ...row }) => row);
          ({ error } = await supabase.from('learning_materials').upsert(legacyRows));
        }
        if (error) throw error;

        const { data: persistedMaterials, error: verifyMaterialsError } = await supabase
          .from('learning_materials')
          .select('id, unit_id, title, type, content_url, content_text')
          .in('id', materialRows.map(material => material.id));
        if (verifyMaterialsError) throw verifyMaterialsError;
        if ((persistedMaterials || []).length !== materialRows.length) {
          throw new Error('Materi berhasil dikirim tetapi tidak seluruhnya ditemukan saat verifikasi ulang Supabase.');
        }
        const persistedMaterialsById = new Map((persistedMaterials || []).map((material: any) => [material.id, material]));
        for (const material of materialRows) {
          const persistedMaterial: any = persistedMaterialsById.get(material.id);
          if (!persistedMaterial
            || persistedMaterial.unit_id !== unitId
            || persistedMaterial.title !== material.title
            || persistedMaterial.type !== material.type
            || (persistedMaterial.content_text || null) !== (material.content_text || null)) {
            throw new Error(`Materi "${material.title}" gagal diverifikasi setelah disimpan ke Supabase.`);
          }
        }

      }

      await this.syncNormalizedQuizzes(savedMaterials);

      const assignmentRows = savedAssignments.map(savedAssignment => ({
          id: savedAssignment.id,
          unit_id: unitId,
          // A task always belongs to the same period as its unit. Using the
          // unit period prevents an old/stale assignment period from failing
          // the instructor ownership policy or being omitted for students.
          period_id: unit.periodId,
          title: savedAssignment.title,
          description: savedAssignment.description || '',
          deadline: normalizeDeadline(savedAssignment.deadline),
          max_score: savedAssignment.maxScore,
          allowed_file_type: savedAssignment.allowedFileType || 'PDF',
          submission_type: savedAssignment.submissionType || 'ASSIGNMENT',
          countdown_enabled: Boolean(savedAssignment.countdownEnabled),
          countdown_minutes: savedAssignment.countdownEnabled ? Math.max(1, Number(savedAssignment.countdownMinutes) || 1) : 0,
          countdown_started_at: savedAssignment.countdownEnabled ? (savedAssignment.countdownStartedAt || new Date().toISOString()) : null,
        }));
      const { data: existingAssignments, error: assignmentReadError } = await supabase
        .from('assignments').select('id').eq('unit_id', unitId);
      if (assignmentReadError) throw assignmentReadError;
      const retainedAssignmentIds = new Set(assignmentRows.map(assignment => assignment.id));
      const removedAssignmentIds = (existingAssignments || []).map((assignment: any) => assignment.id)
        .filter((id: string) => !retainedAssignmentIds.has(id));
      if (removedAssignmentIds.length) {
        const { error } = await supabase.from('assignments').delete().in('id', removedAssignmentIds);
        if (error) throw error;
      }
      if (assignmentRows.length) {
        let { error } = await supabase.from('assignments').upsert(assignmentRows);
        // Keep existing deployments usable until the countdown/submission migrations are applied.
        if (error && /countdown_|submission_type|column .* does not exist/i.test(error.message || '')) {
          const legacyRows = assignmentRows.map(({ submission_type, countdown_enabled, countdown_minutes, countdown_started_at, ...row }) => row);
          ({ error } = await supabase.from('assignments').upsert(legacyRows));
        }
        if (error) throw error;

        const { data: persistedAssignment, error: verifyAssignmentError } = await supabase
          .from('assignments')
          .select('id, unit_id, period_id')
          .in('id', assignmentRows.map(assignment => assignment.id));
        if (verifyAssignmentError) throw verifyAssignmentError;
        if ((persistedAssignment || []).length !== assignmentRows.length) {
          throw new Error('Tugas berhasil dikirim tetapi tidak seluruhnya ditemukan saat verifikasi ulang Supabase.');
        }
        if ((persistedAssignment || []).some((assignment: any) => assignment.unit_id !== unitId || assignment.period_id !== unit.periodId)) {
          throw new Error('Tugas tersimpan pada unit/periode yang berbeda dan dibatalkan.');
        }
      } else {
        // Removing an assignment from the unit must also remove its persisted
        // row; otherwise the next LMS sync will hydrate the deleted task again.
        const { error: assignmentDeleteError } = await supabase
          .from('assignments')
          .delete()
          .eq('unit_id', unitId);
        if (assignmentDeleteError) throw assignmentDeleteError;
      }
      const units = StorageService.getLearningUnits().filter(existing => existing.id !== unit.id && existing.id !== unitId);
      StorageService.saveLearningUnits([...units, savedUnit]);
      return savedUnit;
    } else if (this.isLiveBackend() && !supabase) {
      throw new Error('Supabase belum tersedia; unit pembelajaran belum tersimpan.');
    }
    const units = StorageService.getLearningUnits().filter(existing => existing.id !== unit.id);
    StorageService.saveLearningUnits([...units, unit]);
    return unit;
  }

  static async deleteLearningUnit(unitId: string): Promise<void> {
    if (typeof window !== 'undefined') {
      await mutateNeon('delete_learning_unit', { id: await databaseId(unitId, 'learning-unit') });
    } else if (this.isLiveBackend() && supabase) {
      const { error } = await supabase.from('learning_units').delete().eq('id', await databaseId(unitId, 'learning-unit'));
      if (error) throw error;
    } else if (this.isLiveBackend() && !supabase) {
      throw new Error('Supabase belum tersedia; unit pembelajaran belum dihapus.');
    }
    StorageService.saveLearningUnits(StorageService.getLearningUnits().filter(unit => unit.id !== unitId));
  }

  /** Persist only a unit's sequence number without rewriting its content. */
  static async updateLearningUnitNumber(unitId: string, unitNumber: number): Promise<void> {
    const dbUnitId = await databaseId(unitId, 'learning-unit');
    if (typeof window !== 'undefined') {
      await mutateNeon('update_learning_unit_number', { id: dbUnitId, unitNumber });
    } else if (this.isLiveBackend() && supabase) {
      const { error } = await supabase
        .from('learning_units')
        .update({ unit_number: unitNumber })
        .eq('id', dbUnitId);
      if (error) throw error;
    } else if (this.isLiveBackend() && !supabase) {
      throw new Error('Database server belum tersedia; urutan unit belum tersimpan.');
    }

    const units = StorageService.getLearningUnits().map(unit => (
      unit.id === unitId || unit.id === dbUnitId ? { ...unit, unitNumber } : unit
    ));
    StorageService.saveLearningUnits(units);
  }

  static async submitQuizAttempt(params: {
    sessionToken?: string;
    materialId: string;
    periodId: string;
    answers: Record<string, string>;
  }): Promise<QuizAttemptResult | null> {
    if (!params.sessionToken) return null;
    if (typeof window !== 'undefined') {
      const result = await mutateNeon('submit_quiz', params);
      if (!result) return null;
      return {
        attemptId: result.attemptId || undefined,
        score: Number(result.score || 0),
        correct: Number(result.correct || 0),
        total: Number(result.total || 0),
        passed: result.passed == null ? undefined : Boolean(result.passed),
        submittedAt: new Date().toISOString(),
        answers: Array.isArray(result.answers) ? result.answers.map((answer: any) => ({
          questionId: answer.questionId,
          correctOptionId: answer.correctOptionId || undefined,
          isCorrect: Boolean(answer.isCorrect),
        })) : [],
      };
    }
    if (!this.isLiveBackend() || !supabase) return null;
    const { data, error } = await supabase.rpc('submit_quiz_attempt', {
      p_session_token: params.sessionToken,
      p_material_id: params.materialId,
      p_period_id: params.periodId,
      p_answers: Object.entries(params.answers).map(([questionId, optionId]) => ({ questionId, optionId })),
    });
    if (error) throw error;
    const result = data || {};
    return {
      attemptId: result.attemptId || undefined,
      score: Number(result.score || 0),
      correct: Number(result.correct || 0),
      total: Number(result.total || 0),
      passed: result.passed == null ? undefined : Boolean(result.passed),
      submittedAt: new Date().toISOString(),
      answers: Array.isArray(result.answers) ? result.answers.map((answer: any) => ({
        questionId: answer.questionId,
        correctOptionId: answer.correctOptionId || undefined,
        isCorrect: Boolean(answer.isCorrect),
      })) : [],
    };
  }

  static async getLatestQuizAttempt(params: {
    sessionToken?: string;
    materialId: string;
    periodId: string;
  }): Promise<QuizAttemptResult | null> {
    if (!params.sessionToken) return null;
    if (typeof window !== 'undefined') {
      const data = await mutateNeon('get_quiz_attempt', params);
      if (!data) return null;
      return {
        attemptId: data.attemptId || undefined,
        score: Number(data.score || 0),
        correct: Number(data.correct || 0),
        total: Number(data.total || 0),
        submittedAt: data.submittedAt || new Date().toISOString(),
        answers: Array.isArray(data.answers) ? data.answers.map((answer: any) => ({
          questionId: answer.questionId,
          correctOptionId: answer.correctOptionId || undefined,
          isCorrect: Boolean(answer.isCorrect),
        })) : [],
      };
    }
    if (!this.isLiveBackend() || !supabase) return null;
    const { data, error } = await supabase.rpc('get_student_quiz_attempt', {
      p_session_token: params.sessionToken,
      p_material_id: params.materialId,
      p_period_id: params.periodId,
    });
    if (error) throw error;
    if (!data) return null;
    return {
      attemptId: data.attemptId || undefined,
      score: Number(data.score || 0),
      correct: Number(data.correct || 0),
      total: Number(data.total || 0),
      submittedAt: data.submittedAt || new Date().toISOString(),
      answers: Array.isArray(data.answers) ? data.answers.map((answer: any) => ({
        questionId: answer.questionId,
        correctOptionId: answer.correctOptionId || undefined,
        isCorrect: Boolean(answer.isCorrect),
      })) : [],
    };
  }

  // ====================================================================
  // SUBMISSIONS & ASSESSMENTS
  // ====================================================================
  static async getSubmissions(): Promise<Submission[]> {
    try {
      const neon = await getNeonBootstrapData();
      if (neon?.submissions) {
        return neon.submissions;
      }
    } catch (e) {
      console.warn('Neon getSubmissions fallback:', e);
    }
    if (!this.isLiveBackend() || !supabase) return StorageService.getSubmissions();

    const { data, error } = await supabase.from('submissions').select('*').order('submitted_at', { ascending: false });
    if (error) throw error;

    return (data || []).map((row: any) => ({
      id: row.id,
      assignmentId: row.assignment_id,
      studentId: row.student_id,
      periodId: row.period_id,
      fileName: row.file_name,
      fileUrl: row.file_url,
      fileSize: row.file_size,
      storagePath: row.storage_path || undefined,
      submittedAt: row.submitted_at,
      status: row.status,
      submissionType: row.submission_type || 'ASSIGNMENT',
      reviewFeedback: row.review_feedback || undefined,
      reviewedAt: row.reviewed_at || undefined,
      revisionNumber: Number(row.revision_number || 1),
    }));
  }

  static async getAssessments(): Promise<Assessment[]> {
    try {
      const neon = await getNeonBootstrapData();
      if (neon?.assessments) {
        return neon.assessments;
      }
    } catch (e) {
      console.warn('Neon getAssessments fallback:', e);
    }
    if (!this.isLiveBackend()) return StorageService.getAssessments();
    if (!supabase) throw new Error('Supabase belum tersedia; nilai server tidak dapat dimuat.');
    const { data, error } = await supabase.from('assessments').select('*');
    if (error) throw error;
    return (data || []).map((row: any) => ({
        id: row.id,
        periodId: row.period_id,
        studentId: row.student_id,
        qualityScore: Number(row.quality_score || 0),
        entryBehaviorScore: row.entry_behavior_score == null ? undefined : Number(row.entry_behavior_score),
        subCpmkPracticeScore: row.sub_cpmk_practice_score == null ? undefined : Number(row.sub_cpmk_practice_score),
        assignmentScore: row.assignment_score == null ? undefined : Number(row.assignment_score),
        postTestScore: row.post_test_score == null ? undefined : Number(row.post_test_score),
        postTestFileUrl: row.post_test_file_url || undefined,
        attitudeScore: Number(row.attitude_score || 0),
        creativityScore: Number(row.creativity_score || 0),
        reportScore: Number(row.report_score || 0),
        finalScore: Number(row.final_score || 0),
        qualityScores: row.quality_scores || [],
        attitudeScores: row.attitude_scores || [],
        creativityScores: row.creativity_scores || [],
        reportScores: row.report_scores || [],
        feedback: row.feedback || '',
        isPublished: Boolean(row.is_published),
        publishedAt: row.published_at || undefined,
        gradedAt: row.graded_at,
        updatedAt: row.updated_at,
    }));
  }

  static async getRemedials(): Promise<RemedialAssignment[]> {
    try {
      const neon = await getNeonBootstrapData();
      if (neon?.remedials) {
        return neon.remedials;
      }
    } catch (e) {
      console.warn('Neon getRemedials fallback:', e);
    }
    if (!this.isLiveBackend()) return StorageService.getRemedials();
    if (!supabase) throw new Error('Supabase belum tersedia; remedial server tidak dapat dimuat.');
      const {data,error} = await supabase.from('remedial_assignments').select('*');
    if (error) throw error;
    return (data || []).map((row: any) => ({
      id: row.id, periodId:row.period_id, studentId:row.student_id, title:row.title, description:row.description,
      deadline:row.deadline, status:row.status, submittedAt:row.submitted_at, reviewedAt:row.reviewed_at,
      submissionFileName:row.submission_file_name, submissionStoragePath:row.submission_storage_path,
      submissionFileUrl: row.submission_file_url,
    }));
  }

  static async saveRemedial(remedial: RemedialAssignment): Promise<RemedialAssignment> {
    if (typeof window !== 'undefined') {
      await mutateNeon('save_remedial', { remedial });
    } else if (this.isLiveBackend() && supabase) {
      const {error} = await supabase.from('remedial_assignments').update({
        submission_file_name: remedial.submissionFileName, submission_file_url: remedial.submissionStoragePath || remedial.submissionFileUrl,
        submission_storage_path: remedial.submissionStoragePath || null, submitted_at: remedial.submittedAt, status: remedial.status,
      }).eq('id', remedial.id).select('id').single();
      if (error) throw new Error(`Bukti remedial gagal disimpan: ${error.message}`);
    } else if (this.isLiveBackend() && !supabase) {
      throw new Error('Supabase belum tersedia; remedial tidak disimpan.');
    }
    const signedUrl = remedial.submissionStoragePath
      ? await getSubmissionSignedUrl(remedial.submissionStoragePath)
      : null;
    if (this.isLiveBackend() && supabase && remedial.submissionStoragePath && !signedUrl) {
      throw new Error('Bukti tersimpan tetapi tautan aman belum dapat dibuat. Coba muat ulang sebelum mengirim ulang.');
    }
    const savedRemedial = signedUrl ? { ...remedial, submissionFileUrl: signedUrl } : remedial;
    StorageService.saveRemedials(StorageService.getRemedials().map(r => r.id === remedial.id ? savedRemedial : r));
    return savedRemedial;
  }

  static async saveRemedialDefinition(remedial: RemedialAssignment): Promise<void> {
    if (typeof window !== 'undefined') {
      await mutateNeon('save_remedial', { remedial });
    } else if (this.isLiveBackend() && supabase) {
      const {error} = await supabase.from('remedial_assignments').upsert({
        id: remedial.id, period_id: remedial.periodId, student_id: remedial.studentId,
        title: remedial.title, description: remedial.description, deadline: remedial.deadline,
        submission_file_name: remedial.submissionFileName || null, submission_file_url: remedial.submissionStoragePath || remedial.submissionFileUrl || null,
        submission_storage_path: remedial.submissionStoragePath || null, submitted_at: remedial.submittedAt || null, status: remedial.status, reviewed_at: remedial.reviewedAt || null,
      });
      if (error) throw new Error(`Remedial gagal disimpan: ${error.message}`);
    } else if (this.isLiveBackend() && !supabase) {
      throw new Error('Supabase belum tersedia; remedial tidak disimpan.');
    }
    StorageService.saveRemedials([...StorageService.getRemedials().filter(r => r.id !== remedial.id), remedial]);
  }

  static async saveSubmission(submission: Submission): Promise<Submission> {
    // Keep the upload time as a timezone-aware ISO timestamp. Supabase stores
    // this value in `timestamptz`, and the instructor UI formats it as WITA.
    const persistedSubmission = {
      ...submission,
      submittedAt: new Date().toISOString(),
    };
    if (typeof window !== 'undefined') {
      const res = await mutateNeon('save_submission', { submission: persistedSubmission });
      if (res?.submittedAt) persistedSubmission.submittedAt = res.submittedAt;
    } else if (this.isLiveBackend() && supabase) {
      const submissionClient = supabase;
      const submissionPayload = {
        id: persistedSubmission.id, assignment_id: persistedSubmission.assignmentId, student_id: persistedSubmission.studentId, period_id: persistedSubmission.periodId,
        file_name: persistedSubmission.fileName, file_url: persistedSubmission.fileUrl, file_size: persistedSubmission.fileSize,
        storage_path: persistedSubmission.storagePath || null, submitted_at: persistedSubmission.submittedAt, status: persistedSubmission.status,
        submission_type: persistedSubmission.submissionType || 'ASSIGNMENT',
        review_feedback: persistedSubmission.reviewFeedback || null,
        reviewed_at: persistedSubmission.reviewedAt || null,
        revision_number: persistedSubmission.revisionNumber || 1,
      };
      const persistSubmissionPayload = async (payload: typeof submissionPayload | Omit<typeof submissionPayload, 'submission_type' | 'review_feedback' | 'reviewed_at' | 'revision_number'>) => (
        persistedSubmission.revisionNumber && persistedSubmission.revisionNumber > 1
          ? submissionClient.from('submissions').update(payload).eq('id', persistedSubmission.id).select('submitted_at').single()
          : submissionClient.from('submissions').upsert(payload).select('submitted_at').single()
      );
      let { data, error } = await persistSubmissionPayload(submissionPayload);
      if (error && /submission_type|review_feedback|reviewed_at|revision_number|column .* does not exist/i.test(error.message || '')) {
        const legacyPayload = { ...submissionPayload };
        delete (legacyPayload as any).submission_type;
        delete (legacyPayload as any).review_feedback;
        delete (legacyPayload as any).reviewed_at;
        delete (legacyPayload as any).revision_number;
        ({ data, error } = await persistSubmissionPayload(legacyPayload));
      }
      if (error) throw error;
      if (data?.submitted_at) persistedSubmission.submittedAt = data.submitted_at;
      if (persistedSubmission.storagePath) {
        const signedUrl = await getSubmissionSignedUrl(persistedSubmission.storagePath);
        if (!signedUrl) throw new Error('Pengumpulan tersimpan tetapi tautan aman berkas belum dapat dibuat.');
        persistedSubmission.fileUrl = signedUrl;
      }
    } else if (this.isLiveBackend() && !supabase) {
      throw new Error('Supabase belum tersedia; pengumpulan tidak disimpan.');
    }
    const stored = StorageService.getSubmissions().filter((item) => !(item.assignmentId === persistedSubmission.assignmentId && item.studentId === persistedSubmission.studentId && item.periodId === persistedSubmission.periodId));
    StorageService.saveSubmissions([...stored, persistedSubmission]);
    return persistedSubmission;
  }

  static async reviewSubmission(submission: Submission): Promise<Submission> {
    if (typeof window !== 'undefined') {
      const res = await mutateNeon('review_submission', {
        id: submission.id,
        status: submission.status,
        reviewFeedback: submission.reviewFeedback,
        reviewedAt: submission.reviewedAt,
        revisionNumber: submission.revisionNumber,
      });
      if (res?.submission) {
        submission = { ...submission, ...res.submission };
      }
    } else if (this.isLiveBackend() && supabase) {
      const { data, error } = await supabase
        .from('submissions')
        .update({
          status: submission.status,
          review_feedback: submission.reviewFeedback || null,
          reviewed_at: submission.reviewedAt || null,
        })
        .eq('id', submission.id)
        .select('status, review_feedback, reviewed_at, revision_number')
        .single();
      if (error) {
        if (/review_feedback|reviewed_at|revision_number|column .* does not exist/i.test(error.message || '')) {
          throw new Error('Fitur pemeriksaan tugas belum aktif di Supabase. Jalankan migrasi 0019_submission_review_workflow.sql.');
        }
        throw error;
      }
      submission = {
        ...submission,
        status: data.status,
        reviewFeedback: data.review_feedback || undefined,
        reviewedAt: data.reviewed_at || undefined,
        revisionNumber: Number(data.revision_number || submission.revisionNumber || 1),
      };
    } else if (this.isLiveBackend() && !supabase) {
      throw new Error('Supabase belum tersedia; hasil periksa tugas belum disimpan.');
    }
    const stored = StorageService.getSubmissions().map(item => item.id === submission.id ? submission : item);
    StorageService.saveSubmissions(stored);
    return submission;
  }

  static async saveAssessment(assessment: Assessment): Promise<void> {
    await this.saveAssessmentsBulk([assessment]);
  }

  static async saveAssessmentsBulk(assessments: Assessment[]): Promise<void> {
    if (assessments.length === 0) return;
    if (typeof window !== 'undefined') {
      await mutateNeon('save_assessments_bulk', { assessments });
    } else if (this.isLiveBackend() && supabase) {
      try {
        const { error } = await supabase.from('assessments').upsert(assessments.map(assessment => ({
          id: assessment.id,
          period_id: assessment.periodId,
          student_id: assessment.studentId,
          quality_score: assessment.qualityScore,
          entry_behavior_score: assessment.entryBehaviorScore,
          sub_cpmk_practice_score: assessment.subCpmkPracticeScore,
          assignment_score: assessment.assignmentScore,
          post_test_score: assessment.postTestScore,
          post_test_file_url: assessment.postTestFileUrl,
          attitude_score: assessment.attitudeScore,
          creativity_score: assessment.creativityScore,
          report_score: assessment.reportScore,
          final_score: assessment.finalScore,
          quality_scores: assessment.qualityScores,
          attitude_scores: assessment.attitudeScores,
          creativity_scores: assessment.creativityScores,
          report_scores: assessment.reportScores,
          feedback: assessment.feedback,
          is_published: assessment.isPublished,
          published_at: assessment.publishedAt,
          graded_at: assessment.gradedAt,
          updated_at: new Date().toISOString(),
        })));
        if (error) throw error;
      } catch (err) {
        console.error('Error syncing assessment to Supabase:', err);
        throw err;
      }
    } else if (this.isLiveBackend() && !supabase) {
      throw new Error('Supabase belum tersedia; nilai belum dikonfirmasi tersimpan.');
    }

    const saved = StorageService.getAssessments();
    const updatedKeys = new Set(assessments.map(assessment => `${assessment.periodId}:${assessment.studentId}`));
    StorageService.saveAssessments([
      ...saved.filter(assessment => !updatedKeys.has(`${assessment.periodId}:${assessment.studentId}`)),
      ...assessments,
    ]);
  }

  // ====================================================================
  // ATTENDANCE RECORDS (Presensi 5 Hari)
  // ====================================================================
  static async getAttendance(periodId?: string): Promise<AttendanceRecord[]> {
    try {
      const neon = await getNeonBootstrapData();
      if (neon?.attendance) {
        if (periodId) {
          return neon.attendance.filter((a: any) => a.periodId === periodId);
        }
        return neon.attendance;
      }
    } catch (e) {
      console.warn('Neon getAttendance fallback:', e);
    }
    if (!this.isLiveBackend()) {
      return StorageService.getAttendance();
    }
    if (!supabase) throw new Error('Supabase belum tersedia; presensi server tidak dapat dimuat.');
    let query = supabase.from('attendance_records').select('*');
    if (periodId) {
      query = query.eq('period_id', periodId);
    }
    const { data, error } = await query;
    if (error) throw error;

    return (data || []).map((a: any) => ({
        id: a.id,
        periodId: a.period_id,
        studentId: a.student_id,
        day1: a.day1,
        day2: a.day2,
        day3: a.day3,
        day4: a.day4,
        day5: a.day5,
        percentage: mapAttendancePercentage(a),
        isEligible: Boolean(a.is_eligible ?? true),
        updatedAt: a.updated_at,
    }));
  }

  static async saveAttendanceRecord(record: AttendanceRecord): Promise<void> {
    if (typeof window !== 'undefined') {
      await mutateNeon('save_attendance', { attendance: record });
    } else if (this.isLiveBackend() && supabase) {
      const { error } = await supabase.from('attendance_records').upsert({
          period_id: record.periodId,
          student_id: record.studentId,
          day1: record.day1,
          day2: record.day2,
          day3: record.day3,
          day4: record.day4,
          day5: record.day5,
          percentage: record.percentage,
          is_eligible: record.isEligible,
          updated_at: new Date().toISOString(),
        }, { onConflict: 'period_id,student_id' });
      if (error) throw error;
    } else if (this.isLiveBackend() && !supabase) {
      throw new Error('Supabase belum tersedia; presensi tidak disimpan.');
    }
    const list = StorageService.getAttendance().filter(
      (a) => !(a.periodId === record.periodId && a.studentId === record.studentId)
    );
    StorageService.saveAttendance([...list, record]);
  }

  static async saveAttendanceBulk(records: AttendanceRecord[]): Promise<void> {
    if (records.length === 0) return;
    if (typeof window !== 'undefined') {
      await mutateNeon('save_attendance_bulk', { attendance: records });
    } else if (this.isLiveBackend() && supabase) {
        const rows = records.map((r) => ({
          period_id: r.periodId,
          student_id: r.studentId,
          day1: r.day1,
          day2: r.day2,
          day3: r.day3,
          day4: r.day4,
          day5: r.day5,
          percentage: r.percentage,
          is_eligible: r.isEligible,
          updated_at: new Date().toISOString(),
        }));
        const { error } = await supabase.from('attendance_records').upsert(rows, { onConflict: 'period_id,student_id' });
        if (error) throw error;
    } else if (this.isLiveBackend() && !supabase) {
      throw new Error('Supabase belum tersedia; presensi tidak disimpan.');
    }
    const existing = StorageService.getAttendance();
    const updatedMap = new Map<string, AttendanceRecord>(records.map(r => [`${r.periodId}_${r.studentId}`, r]));
    const merged = [
      ...existing.filter(e => !updatedMap.has(`${e.periodId}_${e.studentId}`)),
      ...records
    ];
    StorageService.saveAttendance(merged);
  }

  // ====================================================================
  // ANNOUNCEMENTS
  // ====================================================================
  static async getAnnouncements(courseId?: string): Promise<Announcement[]> {
    try {
      const neon = await getNeonBootstrapData();
      if (neon?.announcements) {
        if (courseId) {
          return neon.announcements.filter((a: any) => a.courseId === courseId);
        }
        return neon.announcements;
      }
    } catch (e) {
      console.warn('Neon getAnnouncements fallback:', e);
    }
    if (!this.isLiveBackend()) {
      const cached = StorageService.getAnnouncements();
      return courseId ? cached.filter(item => item.courseId === courseId) : cached;
    }
    if (!supabase) throw new Error('Supabase belum tersedia; pengumuman server tidak dapat dimuat.');

    try {
      let query = supabase.from('announcements').select('*').order('published_at', { ascending: false });
      if (courseId) query = query.eq('course_id', courseId);
      const { data, error } = await query;
      if (error) throw error;
      const announcements = (data || []).map((row: any): Announcement => ({
        id: row.id,
        courseId: row.course_id,
        periodId: row.period_id || undefined,
        title: row.title,
        message: row.message,
        priority: row.priority || 'INFO',
        isActive: Boolean(row.is_active),
        publishedAt: row.published_at,
        expiresAt: row.expires_at || undefined,
      }));
      StorageService.saveAnnouncements(announcements);
      return announcements;
    } catch (error) {
      console.warn('Unable to load announcements from Supabase:', error);
      throw error;
    }
  }

  static async saveAnnouncement(announcement: Announcement): Promise<Announcement> {
    let saved = announcement;
    if (typeof window !== 'undefined') {
      await mutateNeon('save_announcement', { announcement });
    } else if (this.isLiveBackend() && supabase) {
      const databaseAnnouncementId = await databaseId(announcement.id, 'announcement');
      const { data, error } = await supabase.from('announcements').upsert({
        id: databaseAnnouncementId,
        course_id: announcement.courseId,
        period_id: announcement.periodId || null,
        title: announcement.title,
        message: announcement.message,
        priority: announcement.priority,
        is_active: announcement.isActive,
        published_at: announcement.publishedAt,
        expires_at: announcement.expiresAt || null,
      }).select('*').single();
      if (error) throw new Error(`Pengumuman gagal disimpan: ${error.message}`);
      saved = {
        ...announcement,
        id: data.id,
        publishedAt: data.published_at,
      };
    } else if (this.isLiveBackend() && !supabase) {
      throw new Error('Supabase belum tersedia; pengumuman belum tersimpan.');
    }

    StorageService.saveAnnouncements([
      ...StorageService.getAnnouncements().filter(item => item.id !== announcement.id && item.id !== saved.id),
      saved,
    ]);
    return saved;
  }

  static async deleteAnnouncement(announcementId: string): Promise<void> {
    if (typeof window !== 'undefined') {
      await mutateNeon('delete_announcement', { id: await databaseId(announcementId, 'announcement') });
    } else if (this.isLiveBackend() && supabase) {
      const { error } = await supabase.from('announcements').delete().eq('id', await databaseId(announcementId, 'announcement'));
      if (error) throw new Error(`Pengumuman gagal dihapus: ${error.message}`);
    } else if (this.isLiveBackend() && !supabase) {
      throw new Error('Supabase belum tersedia; pengumuman belum dihapus.');
    }
    StorageService.saveAnnouncements(StorageService.getAnnouncements().filter(item => item.id !== announcementId));
  }

  // ====================================================================
  // GOOGLE DRIVE INTEGRATION
  // ====================================================================
  static async ensureCourseDriveFolder(
    courseId: string,
    courseName: string,
    academicYear?: string
  ): Promise<{ success: boolean; structure?: any; error?: string }> {
    try {
      const res = await fetch('/api/drive', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'ensure_course_folder',
          payload: { courseId, courseName, academicYear },
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || `Gagal membuat folder Google Drive (HTTP ${res.status})`);
      }
      invalidateNeonBootstrapData();
      return data;
    } catch (err: any) {
      console.warn('ensureCourseDriveFolder error:', err);
      return { success: false, error: err.message };
    }
  }

  static async ensurePeriodDriveFolder(
    courseId: string,
    courseName: string,
    periodId: string,
    periodName: string
  ): Promise<{ success: boolean; structure?: any; error?: string }> {
    try {
      const res = await fetch('/api/drive', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'ensure_period_folder',
          payload: { courseId, courseName, periodId, periodName },
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || `Gagal membuat folder Google Drive (HTTP ${res.status})`);
      }
      invalidateNeonBootstrapData();
      return data;
    } catch (err: any) {
      console.warn('ensurePeriodDriveFolder error:', err);
      return { success: false, error: err.message };
    }
  }

  static async syncAllDriveFolders(): Promise<{ success: boolean; results?: any[]; error?: string }> {
    try {
      const res = await fetch('/api/drive', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'sync_all_courses_and_periods',
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || `Gagal sinkronisasi Google Drive (HTTP ${res.status})`);
      }
      invalidateNeonBootstrapData();
      return data;
    } catch (err: any) {
      console.warn('syncAllDriveFolders error:', err);
      return { success: false, error: err.message };
    }
  }
}
