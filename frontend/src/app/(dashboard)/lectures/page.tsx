'use client';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense } from 'react';
import { useQuery } from '@apollo/client';
import { GET_COURSES } from '@/graphql/course.queries';
import { GET_LECTURES } from '@/graphql/lecture.queries';
import type { DBCourse } from '@/types/course';
import type { DBLecture } from '@/types';
import { sortLectures, statusBadge, isLectureReady } from '@/lib/lectures';

// Render the loading lectures.
function LoadingLectures() {
  return <div role="status" aria-label="Loading lectures" className="px-6 py-8"><div className="h-8 w-56 rounded-control bg-[var(--surface)] animate-pulse"/><div className="mt-5 h-64 rounded-card border border-[var(--border)] bg-white animate-pulse"/></div>;
}
// Render the lecture list.
function LectureList() {
  const params=useSearchParams();
  const filterId=params.get('courseId');
  const {data,loading,error,refetch}=useQuery(GET_LECTURES,{fetchPolicy:'cache-and-network'});
  const {data:courseData}=useQuery(GET_COURSES,{fetchPolicy:'cache-and-network'});
  const lectures:DBLecture[]=data?.lectures??[];
  if(loading&&!data)return <LoadingLectures/>;
  if(error&&!data)return <div role="alert" className="px-6 py-8 text-red-600">Failed to load lectures. <button className="underline" onClick={()=>void refetch().catch(()=>undefined)}>Try again</button></div>;
  const selectedCourse:DBCourse|undefined=(courseData?.courses??[]).find((c:DBCourse)=>String(c.id)===filterId);
  const ordered=sortLectures(filterId?lectures.filter(l=>String(l.courseId)===filterId):lectures);
  const firstReady=ordered.find(l=>isLectureReady(l.status));
  return <div className="px-6 py-8">
    {selectedCourse&&<p className="mb-4 text-label text-[var(--muted)]"><Link href="/courses" className="hover:text-[var(--accent)]">All Courses</Link> / {selectedCourse.title}</p>}
    {error&&data&&<p role="status" className="mb-4 text-caption text-[var(--muted)]">Showing previously loaded lectures. <button className="underline" onClick={()=>void refetch().catch(()=>undefined)}>Retry refresh</button></p>}
    <div className="flex gap-5 items-start">
      <div className="flex-1 min-w-0 bg-white rounded-card border border-[var(--border)] shadow-md flex flex-col overflow-hidden">
        <div className="px-4 py-4 border-b border-[var(--border)]"><div className="flex items-center justify-between">
          <div><h1 className="text-h2 font-semibold text-[var(--text)]">{selectedCourse?selectedCourse.title:'All Lectures'}</h1><p className="text-label text-[var(--muted)] mt-1">{ordered.length} lecture{ordered.length!==1?'s':''} available</p></div>
          {firstReady&&<Link href={`/lecture/${firstReady.id}`} className="flex items-center gap-2 h-10 px-5 bg-[var(--accent)] hover:bg-[var(--accent-deep)] text-white rounded-control text-label font-semibold transition-colors shrink-0"><i className="fas fa-book-open text-[10px]"/>Start Learning</Link>}
        </div></div>
        <div>{ordered.length===0?<div className="text-center py-16 text-[var(--muted)]"><i className="fas fa-book text-3xl mb-3 block"/><p className="text-sm font-semibold">No lectures yet</p><p className="text-xs mt-1">Check back soon.</p></div>:ordered.map(lec=>{
          const badge=statusBadge(lec.status),ready=isLectureReady(lec.status);
          const contents=<>
            <div className="flex-1 min-w-0"><p className="text-label font-semibold leading-snug line-clamp-2 mb-2 text-[var(--text)]">{lec.title}</p>{!ready&&<span className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-caption font-medium ${badge.color}`}><i className="fas fa-clock text-[9px]"/>{badge.label}</span>}</div>
            {ready&&<i className="fas fa-chevron-right text-[var(--muted)] text-[11px] shrink-0 self-center"/>}
          </>;
          const style='group flex gap-3 px-4 py-3 border-b border-[var(--border)] transition-colors ';
          return ready?<Link key={lec.id} href={`/lecture/${lec.id}`} className={style+'cursor-pointer hover:bg-[var(--surface)]'}>{contents}</Link>:<div key={lec.id} aria-disabled="true" className={style+'opacity-60 cursor-default'}>{contents}</div>;
        })}</div>
      </div>
    </div>
  </div>;
}
// Render the lectures page.
export default function LecturesPage(){return <Suspense fallback={<LoadingLectures/>}><LectureList/></Suspense>;}
