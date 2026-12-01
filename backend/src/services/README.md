# Backend services

| Folder | Feature |
| --- | --- |
| [accounts](accounts/) | Signup, sessions, account management, admin invites, and account emails |
| [analytics](analytics/) | Admin dashboards and lecture readiness metrics |
| [chat](chat/) | Lecture chat, question routing, answer generation, greetings, and question quotas |
| [courses](courses/) | Course and lecture records, lecture summaries, and lecture agent profiles |
| [datasets](datasets/) | Dataset uploads, document ingestion, chunking, versioning, and re-embedding |
| [evaluation](evaluation/) | Golden cases and RAG benchmarks |
| [learning-outcomes](learning-outcomes/) | Course learning outcomes, supporting evidence, and faculty learning gaps |
| [learning-progress](learning-progress/) | Student progress and revision plans |
| [notifications](notifications/) | Student notifications |
| [observability](observability/) | Traces, sessions, monitoring, and metrics |
| [quizzes](quizzes/) | Practice quiz generation, evidence selection, grading, and retakes |
| [retrieval](retrieval/) | Dataset search, query rewriting, embeddings, ranking, and answer memory |
| [transcripts](transcripts/) | Lecture transcript uploads, subtitle parsing, and playback timestamp lookup |
| [tutoring](tutoring/) | Tutoring modes, Socratic state, misconceptions, and applied examples |
| [video-recommendations](video-recommendations/) | YouTube search and video recommendations |

For questions about a paused video, start with [lecture-transcript.service.ts](transcripts/lecture-transcript.service.ts) to trace the timestamp lookup and [concept-application.service.ts](tutoring/concept-application.service.ts) to trace how the topic guides dataset retrieval.
