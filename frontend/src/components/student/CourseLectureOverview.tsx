'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { useQuery } from '@apollo/client';
import { ArrowRight, CalendarDays, Check, ChevronDown, ChevronRight } from 'lucide-react';
import { SiteFooter } from '@/components/layout/SiteFooter';
import { CourseCover } from '@/components/student/CourseCover';
import { GET_COURSE_LECTURE_DETAILS } from '@/graphql/lecture.queries';
import { GET_LEARNING_OUTCOMES } from '@/graphql/learning-outcome.queries';
import { renderAnswer } from '@/lib/format-answer';
import { isLectureReady, lectureDescription, notReadyMessage, statusBadge } from '@/lib/lectures';
import type { DBLecture } from '@/types';
import type { DBCourse } from '@/types/course';

interface LectureDetail {
  lectureId: string;
  summary: string | null;
  topics: string[];
}

const help = [
  {
    question: 'How do I open a lecture?',
    answer: 'Expand its row in Course content, then select Open lecture. Start learning opens the first lecture with a ready tutor.',
  },
  {
    question: 'When can I ask the tutor questions?',
    answer: 'You can ask once the lecture shows Tutor ready. While its material is being prepared, you can browse any available lecture details here.',
  },
  {
    question: 'How do I practice what I learned?',
    answer: 'Open Practice quizzes and select the lectures you want to review. Practice questions are based on the material from the lectures you select.',
  },
];

function CourseCurriculum({ lectures, details, detailsLoading }: {
  lectures: DBLecture[];
  details: ReadonlyMap<string, LectureDetail>;
  detailsLoading: boolean;
}) {
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const allExpanded = lectures.every(lecture => expanded.has(lecture.id));

  const toggleLecture = (id: string) => {
    setExpanded(current => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <section id="course-content" aria-labelledby="course-content-heading" className="scroll-mt-24">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <h2 id="course-content-heading" className="text-h2 font-semibold text-[var(--text)]">Course content</h2>
        {lectures.length > 0 && (
          <button
            type="button"
            onClick={() => setExpanded(allExpanded ? new Set() : new Set(lectures.map(lecture => lecture.id)))}
            className="rounded-control px-2 py-1 text-label font-semibold text-[var(--accent)] hover:bg-[var(--accent-soft)]"
          >
            {allExpanded ? 'Collapse all' : 'Expand all'}
          </button>
        )}
      </div>

      {lectures.length === 0 ? (
        <p className="rounded-card border border-[var(--border)] bg-[var(--card)] p-6 text-label text-[var(--muted)]">No lectures yet.</p>
      ) : (
        <ol className="divide-y divide-[var(--border)] rounded-card border border-[var(--border)] bg-[var(--card)]">
          {lectures.map(lecture => {
            const open = expanded.has(lecture.id);
            const detail = details.get(lecture.id);
            const description = lectureDescription(lecture.title, lecture.description);
            const ready = isLectureReady(lecture.status);
            const badge = statusBadge(lecture.status);
            const buttonId = `lecture-heading-${lecture.id}`;
            const panelId = `lecture-content-${lecture.id}`;

            return (
              <li key={lecture.id}>
                <h3>
                  <button
                    id={buttonId}
                    type="button"
                    aria-expanded={open}
                    aria-controls={panelId}
                    onClick={() => toggleLecture(lecture.id)}
                    className="flex w-full items-start gap-3 rounded-control px-4 py-4 text-left hover:bg-[var(--surface)] sm:px-5"
                  >
                    <ChevronDown className={`mt-0.5 h-4 w-4 shrink-0 text-[var(--accent)] transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden="true" />
                    <span className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-3 gap-y-2">
                      <span className="min-w-0 break-words text-label font-semibold text-[var(--text)]">{lecture.title}</span>
                      <span className={`shrink-0 rounded-full px-2.5 py-0.5 text-caption font-medium ${badge.color}`}>{badge.label}</span>
                    </span>
                  </button>
                </h3>
                <div id={panelId} aria-labelledby={buttonId} hidden={!open} className="space-y-4 px-4 pb-5 pl-11 text-label text-[var(--muted)] sm:pr-5 sm:pl-12">
                  {open && (
                    <>
                      {description && <p className="whitespace-pre-line break-words leading-relaxed">{description}</p>}
                      {!!detail?.topics.length && (
                        <ul aria-label="Lecture topics" className="flex flex-wrap gap-2">
                          {detail.topics.map(topic => (
                            <li key={topic} className="max-w-full break-words rounded-control bg-[var(--surface)] px-2.5 py-1 text-caption text-[var(--text)]">{topic}</li>
                          ))}
                        </ul>
                      )}
                      {detail?.summary && (
                        <div className="rounded-control border border-[var(--border)] bg-[var(--surface)] p-4 leading-relaxed">
                          <p className="mb-2 font-semibold text-[var(--text)]">Lecture summary</p>
                          {renderAnswer(detail.summary.replace(/^#{1,6}[ \t]+(.+)$/gm, '**$1**'))}
                        </div>
                      )}
                      {detailsLoading && !detail && <p role="status">Loading lecture details…</p>}
                      {ready ? (
                        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                          <Link href={`/lecture/${encodeURIComponent(lecture.id)}`} aria-label={`Open ${lecture.title}`} className="inline-flex items-center gap-2 font-semibold text-[var(--accent)] hover:underline">
                            Open lecture <ArrowRight className="h-4 w-4" aria-hidden="true" />
                          </Link>
                          {lecture.agentName && <span className="text-caption">{lecture.agentName} · AI tutor</span>}
                        </div>
                      ) : (
                        <p>{notReadyMessage(lecture.status)}</p>
                      )}
                    </>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}

export function CourseLectureOverview({ course, courses, lectures, refreshingFailed, retryLectures }: {
  course: DBCourse;
  courses: DBCourse[];
  lectures: DBLecture[];
  refreshingFailed: boolean;
  retryLectures: () => void;
}) {
  const router = useRouter();
  const variables = { courseId: Number(course.id) };
  const { data, loading, error, refetch } = useQuery<{ courseLectureDetails: LectureDetail[] }>(GET_COURSE_LECTURE_DETAILS, { variables, fetchPolicy: 'cache-and-network' });
  const { data: outcomeData } = useQuery<{ courseLearningOutcomes: { id: number; description: string }[] }>(GET_LEARNING_OUTCOMES, { variables });
  const details = new Map((data?.courseLectureDetails ?? []).map(detail => [detail.lectureId, detail]));
  const outcomes = outcomeData?.courseLearningOutcomes ?? [];
  const topics = Array.from(new Set(lectures.flatMap(lecture => details.get(lecture.id)?.topics.slice(0, 1) ?? []))).slice(0, 8);
  const overviewItems = outcomes.length > 0
    ? outcomes.map(outcome => ({ id: outcome.id, text: outcome.description }))
    : topics.map(topic => ({ id: topic, text: topic }));
  const readyLectures = lectures.filter(lecture => isLectureReady(lecture.status));
  const firstReady = readyLectures[0];
  const updated = new Date(course.updatedAt);

  return (
    <>
      <main>
        <header id="course-overview" className="scroll-mt-24 border-b border-[var(--border)] bg-[var(--card)]">
          <div className="mx-auto max-w-[1400px] px-6 py-8 md:py-11">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
              <nav aria-label="Breadcrumb" className="flex flex-wrap items-center gap-2 text-caption text-[var(--muted)]">
                <Link href="/courses" className="font-semibold text-[var(--accent)] hover:underline">All courses</Link>
                <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                <span aria-current="page">{course.title}</span>
              </nav>
              {courses.length > 1 && (
                <label className="flex min-w-0 max-w-full items-center gap-2 text-caption font-semibold text-[var(--muted)]">
                  Course
                  <select
                    value={course.id}
                    onChange={event => router.push(`/lectures?courseId=${encodeURIComponent(event.target.value)}`)}
                    className="min-w-0 max-w-[260px] rounded-control border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-label text-[var(--text)] focus:border-[var(--accent)]"
                  >
                    {courses.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
                  </select>
                </label>
              )}
            </div>
            <h1 className="max-w-4xl break-words text-h1 font-semibold text-[var(--text)] md:text-display">{course.title}</h1>
            {course.subtitle && <p className="mt-3 max-w-3xl text-h3 text-[var(--muted)]">{course.subtitle}</p>}
            {course.description && <p className="mt-3 max-w-3xl whitespace-pre-line break-words text-body text-[var(--muted)]">{course.description}</p>}
            {Number.isFinite(updated.getTime()) && (
              <p className="mt-5 flex items-center gap-2 text-caption text-[var(--muted)]">
                <CalendarDays className="h-4 w-4" aria-hidden="true" />
                Last updated <time dateTime={course.updatedAt}>{updated.toLocaleDateString('en-GB', { dateStyle: 'medium' })}</time>
              </p>
            )}
          </div>
        </header>

        <div className="mx-auto grid max-w-[1400px] gap-7 px-6 py-8 lg:grid-cols-[minmax(0,1fr)_340px] lg:items-start">
          <aside aria-labelledby="course-glance" className="overflow-hidden rounded-card border border-[var(--border)] bg-[var(--card)] lg:order-2 lg:sticky lg:top-24">
            <CourseCover url={course.thumbnailUrl} />
            <div className="space-y-4 p-5">
              <h2 id="course-glance" className="text-h3 font-semibold text-[var(--text)]">Course at a glance</h2>
              <dl className="grid grid-cols-2 gap-3 text-caption text-[var(--muted)]">
                <div className="flex flex-col"><dt className="order-2">Lectures</dt><dd className="text-h2 font-semibold text-[var(--text)]">{lectures.length}</dd></div>
                <div className="flex flex-col"><dt className="order-2">AI tutors ready</dt><dd className="text-h2 font-semibold text-[var(--text)]">{readyLectures.length}</dd></div>
              </dl>
              {firstReady && (
                <div className="space-y-3">
                  <Link href={`/lecture/${encodeURIComponent(firstReady.id)}`} className="flex items-center justify-center gap-2 rounded-control bg-[var(--accent)] px-4 py-2.5 text-label font-semibold text-white hover:bg-[var(--accent-deep)]">
                    Start learning <ArrowRight className="h-4 w-4" aria-hidden="true" />
                  </Link>
                  <Link href={`/practice?courseId=${encodeURIComponent(course.id)}`} className="block text-center text-label font-semibold text-[var(--accent)] hover:underline">
                    Practice quizzes
                  </Link>
                </div>
              )}
            </div>
          </aside>

          <div className="min-w-0 space-y-8 lg:order-1">
            {refreshingFailed && (
              <p role="status" className="text-caption text-[var(--muted)]">
                Showing previously loaded lectures. <button type="button" className="underline" onClick={retryLectures}>Retry refresh</button>
              </p>
            )}
            {overviewItems.length > 0 && (
              <section aria-labelledby="course-topics-heading" className="rounded-card border border-[var(--border)] bg-[var(--card)] p-5 sm:p-6">
                <h2 id="course-topics-heading" className="mb-4 text-h2 font-semibold text-[var(--text)]">
                  {outcomes.length > 0 ? "What you'll learn" : 'Topics covered'}
                </h2>
                <ul className="grid gap-x-6 gap-y-3 text-label text-[var(--muted)] sm:grid-cols-2">
                  {overviewItems.map(item => (
                    <li key={item.id} className="flex min-w-0 items-start gap-2.5">
                      <Check className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent)]" aria-hidden="true" />
                      <span className="min-w-0 break-words">{item.text}</span>
                    </li>
                  ))}
                </ul>
              </section>
            )}
            {error && (
              <p role="status" className="text-caption text-[var(--muted)]">
                Lecture summaries could not be refreshed. <button type="button" className="underline" onClick={() => void refetch().catch(() => undefined)}>Retry</button>
              </p>
            )}
            <CourseCurriculum lectures={lectures} details={details} detailsLoading={loading} />

            <section id="course-questions" aria-labelledby="course-questions-heading" className="scroll-mt-24 rounded-card border border-[var(--border)] bg-[var(--card)] p-5 sm:p-6">
              <h2 id="course-questions-heading" className="mb-2 text-h2 font-semibold text-[var(--text)]">Common questions</h2>
              <div className="divide-y divide-[var(--border)]">
                {help.map(({ question, answer }) => (
                  <details key={question} className="group py-3">
                    <summary className="flex cursor-pointer list-none items-center justify-between gap-3 rounded-control text-label font-semibold text-[var(--text)] [&::-webkit-details-marker]:hidden">
                      {question} <ChevronDown className="h-4 w-4 shrink-0 text-[var(--muted)] group-open:rotate-180" aria-hidden="true" />
                    </summary>
                    <p className="mt-2 text-label leading-relaxed text-[var(--muted)]">{answer}</p>
                  </details>
                ))}
              </div>
            </section>
          </div>
        </div>
      </main>
      <SiteFooter
        sectionLinks={[
          { href: '#course-overview', label: 'Course overview' },
          { href: '#course-content', label: 'Course content' },
          { href: '#course-questions', label: 'Questions' },
        ]}
        accountLink={{ href: '/profile/activity', label: 'My Activity' }}
      />
    </>
  );
}
