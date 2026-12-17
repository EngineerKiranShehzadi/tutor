'use client';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense } from 'react';
import { useQuery } from '@apollo/client';
import { LoaderCircle } from 'lucide-react';
import { SiteFooter } from '@/components/layout/SiteFooter';
import { CourseLectureOverview } from '@/components/student/CourseLectureOverview';
import { GET_COURSES } from '@/graphql/course.queries';
import { GET_LECTURES } from '@/graphql/lecture.queries';
import { sortLectures } from '@/lib/lectures';
import type { DBCourse } from '@/types/course';
import type { DBLecture } from '@/types';

const pageWidth = 'mx-auto max-w-[1400px] px-6 py-8';

function LoadingLectures() {
  return (
    <main className={pageWidth}>
      <p role="status" className="flex items-center gap-2 text-label text-[var(--muted)]">
        <LoaderCircle className="h-4 w-4 motion-safe:animate-spin" aria-hidden="true" />
        Loading lectures…
      </p>
    </main>
  );
}

function LectureLoadError({ message, retry }: { message: string; retry: () => void }) {
  return (
    <main className={pageWidth}>
      <p role="alert" className="rounded-card border border-[var(--border)] bg-[var(--card)] p-5 text-label text-[var(--text)]">
        {message} <button type="button" className="font-semibold text-[var(--accent)] underline" onClick={retry}>Try again</button>
      </p>
    </main>
  );
}

function NoCourse({ courseRequested }: { courseRequested: boolean }) {
  return (
    <>
      <main id="lectures" className={pageWidth + ' scroll-mt-24'}>
        <h1 className="text-h2 font-semibold text-[var(--text)]">{courseRequested ? 'Course unavailable' : 'No courses available yet'}</h1>
        <Link href="/courses" className="mt-3 inline-block text-label font-semibold text-[var(--accent)] hover:underline">Back to courses</Link>
      </main>
      <SiteFooter
        sectionLinks={[{ href: '#lectures', label: 'Lectures' }]}
        accountLink={{ href: '/profile/activity', label: 'My Activity' }}
      />
    </>
  );
}

function LectureList() {
  const courseId = useSearchParams().get('courseId');
  const lectureQuery = useQuery<{ lectures: DBLecture[] }>(GET_LECTURES, { fetchPolicy: 'cache-and-network' });
  const courseQuery = useQuery<{ courses: DBCourse[] }>(GET_COURSES, { fetchPolicy: 'cache-and-network' });
  const courses = courseQuery.data?.courses.filter(course => !course.archivedAt) ?? [];
  const activeLectures = lectureQuery.data?.lectures.filter(lecture => !lecture.archivedAt) ?? [];
  const course = courseId === null
    ? courses.find(item => activeLectures.some(lecture => lecture.courseId === item.id)) ?? courses[0]
    : courses.find(item => item.id === courseId);
  const retryLectures = () => { void lectureQuery.refetch().catch(() => undefined); };

  if (!course) {
    if (courseQuery.loading) return <LoadingLectures />;
    if (courseQuery.error) {
      return <LectureLoadError message="The course could not be loaded." retry={() => void courseQuery.refetch().catch(() => undefined)} />;
    }
    return <NoCourse courseRequested={courseId !== null} />;
  }

  if (lectureQuery.loading && !lectureQuery.data) return <LoadingLectures />;
  if (lectureQuery.error && !lectureQuery.data) {
    return <LectureLoadError message="Lectures could not be loaded." retry={retryLectures} />;
  }

  const lectures = sortLectures(activeLectures.filter(lecture => lecture.courseId === course.id));
  return (
    <CourseLectureOverview
      key={course.id}
      course={course}
      courses={courses}
      lectures={lectures}
      refreshingFailed={Boolean(lectureQuery.error)}
      retryLectures={retryLectures}
    />
  );
}

export default function LecturesPage() {
  return (
    <Suspense fallback={<LoadingLectures />}>
      <LectureList />
    </Suspense>
  );
}
