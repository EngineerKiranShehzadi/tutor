'use client';
import Link from 'next/link';
import { useQuery } from '@apollo/client';
import { ArrowRight, Bot, Layers3, LoaderCircle } from 'lucide-react';
import { SiteFooter } from '@/components/layout/SiteFooter';
import { CourseCover } from '@/components/student/CourseCover';
import { GET_COURSES } from '@/graphql/course.queries';
import type { DBCourse } from '@/types/course';

function CourseCard({ course }: { course: DBCourse }) {
  return (
    <Link
      href={`/lectures?courseId=${encodeURIComponent(course.id)}`}
      className="group flex min-w-0 flex-col overflow-hidden rounded-card border border-[var(--border)] bg-[var(--card)] shadow-sm transition-colors hover:border-[var(--accent)]"
    >
      <CourseCover url={course.thumbnailUrl} />

      <div className="flex flex-1 flex-col p-5">
        <h3 className="text-h3 font-semibold text-[var(--text)]">{course.title}</h3>
        {course.subtitle && <p className="mt-1.5 text-label text-[var(--muted)]">{course.subtitle}</p>}
        {course.description && (
          <p className="mt-2 line-clamp-2 text-label text-[var(--muted)]">{course.description}</p>
        )}

        <div className="mt-auto pt-5">
          <div className="flex flex-wrap gap-x-4 gap-y-1.5 text-caption text-[var(--muted)]">
            <span className="inline-flex items-center gap-1.5">
              <Layers3 className="h-4 w-4" aria-hidden="true" />
              {course.lectureCount} {course.lectureCount === 1 ? 'lecture' : 'lectures'}
            </span>
            <span className="inline-flex items-center gap-1.5">
              <Bot className="h-4 w-4" aria-hidden="true" />
              {course.readyCount} AI {course.readyCount === 1 ? 'tutor' : 'tutors'} ready
            </span>
          </div>
          <span className="mt-4 flex items-center justify-center gap-2 rounded-control bg-[var(--accent-soft)] px-3.5 py-2.5 text-label font-semibold text-[var(--accent)] transition-colors group-hover:bg-[var(--accent)] group-hover:text-white group-focus-visible:bg-[var(--accent)] group-focus-visible:text-white">
            View lectures <ArrowRight className="h-4 w-4" aria-hidden="true" />
          </span>
        </div>
      </div>
    </Link>
  );
}

export default function CoursesPage() {
  const { data, loading, error, refetch } = useQuery<{ courses: DBCourse[] }>(GET_COURSES, {
    fetchPolicy: 'cache-and-network',
  });
  const courses = data?.courses ?? [];
  const retry = () => void refetch().catch(() => undefined);

  return (
    <div className="flex min-h-[calc(100dvh-72px)] flex-col">
      <main className="mx-auto w-full max-w-[1400px] flex-1 px-6 py-8">
        <header className="mb-7">
          <h1 className="text-h2 font-semibold text-[var(--text)]">Courses</h1>
          <p className="mt-1 text-label text-[var(--muted)]">Choose a course to explore its lectures and AI tutors.</p>
        </header>

        <section id="institute-courses" aria-labelledby="institute-courses-heading" className="scroll-mt-24">
          <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
            <div>
              <h2 id="institute-courses-heading" className="text-h2 font-semibold text-[var(--text)]">Institute Courses</h2>
              <p className="mt-1 text-label text-[var(--muted)]">Courses provided by your institute, available to every student.</p>
            </div>
            <Link href="/practice" className="inline-flex items-center gap-1.5 text-label font-semibold text-[var(--accent)] hover:underline">
              Practice Quiz <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </Link>
          </div>

          {error && data && (
            <p role="status" className="mb-4 text-caption text-[var(--muted)]">
              Showing previously loaded courses. <button type="button" className="underline" onClick={retry}>Retry refresh</button>
            </p>
          )}
          {loading && !data ? (
            <p role="status" className="flex items-center gap-2 py-4 text-label text-[var(--muted)]">
              <LoaderCircle className="h-4 w-4 motion-safe:animate-spin" aria-hidden="true" />
              Loading courses…
            </p>
          ) : error && !data ? (
            <div role="alert" className="rounded-card border border-[var(--border)] bg-[var(--card)] p-8 text-center">
              <p className="mb-4 text-red-600">Courses could not be loaded.</p>
              <button type="button" onClick={retry} className="rounded-control bg-[var(--accent)] px-4 py-2 text-label text-white transition-colors hover:bg-[var(--accent-deep)]">Try again</button>
            </div>
          ) : courses.length === 0 ? (
            <div className="rounded-card border border-[var(--border)] bg-[var(--card)] py-16 text-center text-[var(--muted)]">
              <Layers3 className="mx-auto mb-3 h-8 w-8" aria-hidden="true" />
              <p className="font-semibold">No courses available yet</p>
            </div>
          ) : (
            <div className={courses.length === 1 ? 'grid max-w-[560px] gap-5' : 'grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4'}>
              {courses.map(course => <CourseCard key={course.id} course={course} />)}
            </div>
          )}
        </section>
      </main>
      <SiteFooter
        sectionLinks={[{ href: '#institute-courses', label: 'Institute Courses' }]}
        accountLink={{ href: '/profile/activity', label: 'My Activity' }}
      />
    </div>
  );
}
