export const typeDefs = `#graphql

  # ── Common ───────────────────────────────────────────
  type SuccessResponse {
    success: Boolean!
    message: String!
  }

  # ── Auth inputs ───────────────────────────────────────
  input RequestPasswordResetInput  { email: String! }
  input ResendPasswordResetOtpInput { email: String! }
  input VerifyOtpInput { email: String!, code: String! }
  input ResetPasswordInput {
    email:           String!
    newPassword:     String!
    confirmPassword: String!
  }
  input SignupInput { name: String!, email: String!, password: String! }
  input ResendSignupOtpInput  { email: String! }
  input VerifySignupOtpInput  { email: String!, code: String! }

  type SignupInitiatedPayload { email: String!, message: String! }
  type AuthUserPayload { id: String!, name: String!, email: String!, role: String! }
  type SignupVerifyPayload { accessToken: String!, user: AuthUserPayload! }

  # ── Courses ───────────────────────────────────────────
  type Course {
    id: String!
    title: String!
    subtitle: String!
    description: String!
    lectureCount: Int!
    readyCount: Int!
    thumbnailUrl: String
    createdAt: String!
    updatedAt: String!
    # Set when the course has been withdrawn from use; null while it is active.
    archivedAt: String
  }
  input CreateCourseInput {
    title: String!
    subtitle: String
    description: String
  }
  input UpdateCourseInput {
    title: String
    subtitle: String
    description: String
  }

  # ── Lecture ───────────────────────────────────────────
  type CourseLectureDetail {
    lectureId: String!
    summary: String
    topics: [String!]!
  }

  type Lecture {
    id:              String!
    courseId:        String!
    agentName:       String
    title:           String!
    description:     String
    youtubeVideoId:  String
    status:          String!
    # Set when the lecture has been withdrawn; null while it is active.
    archivedAt:      String
    progressCurrent: Int!
    progressTotal:   Int!
    createdAt:       String!
    updatedAt:       String!
  }

  input CreateLectureInput {
    title:       String!
    description: String
    # The lecture's AI agent profile is created together with the lecture
    # (see lecture.service.ts createLecture); chat serves it once the
    # dataset reaches READY.
    agentName:         String!
    agentInstructions: String!
    courseId: Int
  }

  input UpdateLectureInput {
    title:       String
    description: String
    courseId:    Int
  }

  # ── Chat / RAG ────────────────────────────────────────
  input LecturePlaybackInput {
    videoId: String!
    positionMs: Int!
  }

  input AskLectureAgentInput {
    lectureId: Int!
    question:  String!
    sessionId: Int!
    tutoringMode: String
    replaceFromTurnId: Int
    playback: LecturePlaybackInput
  }

  type ChatSession {
    id:            Int!
    title:         String!
    messageCount:  Int!
    firstQuestion: String
    createdAt:     String!
    updatedAt:     String!
  }

  type ChunkSource {
    id: Int!
    lectureId: Int!
    locator: String
  }

  type ChatAnswerResponse {
    answer:  String!
    sources: [ChunkSource!]!
    turnId: Int
  }

  type ChatHistoryPage {
    entries: [ChatHistoryEntry!]!
    total:   Int!
    hasMore: Boolean!
  }

  type ChatHistoryEntry {
    id:           Int!
    question:     String!
    answer:       String!
    sources:      [ChunkSource!]!
    createdAt:    String!
    displayLabel: String
    answerFeedback: AnswerFeedback
  }

  enum AnswerFeedback {
    THUMBS_UP
    THUMBS_DOWN
  }

  type AnswerFeedbackCounts {
    thumbsUp: Int!
    thumbsDown: Int!
  }

  # ── Analytics ─────────────────────────────────────────
  type AnalyticsSummary {
    totalStudents:  Int!
    totalLectures:  Int!
    totalQuestions: Int!
    readyAgents:    Int!
  }

  type QuestionPerLecture {
    lectureId:    Int!
    lectureTitle: String!
    count:        Int!
  }

  type RecentQuestion {
    id:           Int!
    studentName:  String!
    studentEmail: String!
    lectureId:    Int!
    lectureTitle: String!
    courseId:     Int!
    courseTitle:  String!
    question:     String!
    # What the tutor replied. Stored in chat_history since the first question
    # was ever asked; nothing displayed it until this field existed.
    answer:       String!
    # The three below come from rag_request_log via chat_history.trace_id, so
    # they are nullable: that column was added later and is NULL on older
    # rows, which still have a perfectly good question and answer.
    traceId:        String
    outcome:        String
    notFoundReason: String
    createdAt:    String!
  }

  type RecentQuestionPage {
    items:   [RecentQuestion!]!
    total:   Int!
    hasMore: Boolean!
  }

  type LectureStatusEntry {
    id:     Int!
    title:  String!
    status: String!
  }

  type StudentEntry {
    id:            String!
    name:          String!
    email:         String!
    createdAt:     String!
    questionCount: Int!
    status:        String!
  }

  # One page of students (AD6). total = rows matching the filters; the
  # summary counts cover every student.
  type StudentPage {
    items:         [StudentEntry!]!
    total:         Int!
    hasMore:       Boolean!
    totalStudents: Int!
    activeCount:   Int!
    inactiveCount: Int!
  }

  # ── User Management ───────────────────────────────────
  type UserManagementEntry {
    id:         String!
    name:       String!
    email:      String!
    role:       String!
    isVerified: Boolean!
    createdAt:  String!
  }

  # One page of users (AD6); the summary counts cover every user.
  type AdminInvitation {
    id:            Int!
    email:         String!
    invitedByName: String
    createdAt:     String!
    expiresAt:     String!
    # PENDING or EXPIRED. An accepted invitation is not returned.
    status:        String!
  }

  type AdminInviteResult {
    # GRANTED when the address already had an account and is now an admin,
    # INVITED when it was emailed and is waiting for a signup.
    outcome: String!
    email:   String!
    name:    String
    # False when the message could not be sent. The role change or the
    # invitation still stands; only the notification failed.
    emailed: Boolean!
  }

  type UserPage {
    items:        [UserManagementEntry!]!
    total:        Int!
    hasMore:      Boolean!
    totalUsers:   Int!
    studentCount: Int!
    adminCount:   Int!
  }

  # ── Q&A Chunks (dataset preview) ──────────────────────
  type QnaChunk {
    id:        Int!
    topic:     String
    question:  String!
    answer:    String!
    startTime: String
    endTime:   String
    keywords:  String
  }

  type QnaChunkPage {
    items:   [QnaChunk!]!
    total:   Int!
    hasMore: Boolean!
  }

  # ── AI Agent Detail ────────────────────────────────────
  type LectureAgentDetail {
    id:         Int!
    title:      String!
    status:     String!
    # Embedded pieces in the live dataset (a long answer is several pieces).
    chunkCount: Int!
    # Q&A pairs in the live dataset — what the lecture page lists.
    qaCount:    Int!
    createdAt:  String!
    updatedAt:  String!
    # Operational readiness (additive): status is dataset processing only.
    # agentProfileStatus: ACTIVE | INACTIVE | MISSING.
    # chatReady: status READY AND an active agent profile AND a fully embedded
    # active dataset version (what chat will serve).
    # notReadyReason: why the dataset is not ready (null when it is).
    agentProfileStatus: String!
    chatReady:          Boolean!
    notReadyReason:     String
  }

  # ── Student Journey ───────────────────────────────────
  type JourneyQuestion {
    id:           Int!
    question:     String!
    lectureTitle: String!
    lectureId:    Int!
    createdAt:    String!
  }

  type LectureEngagement {
    lectureId:     Int!
    lectureTitle:  String!
    questionCount: Int!
    firstAsked:    String!
    lastAsked:     String!
  }

  type StudentJourney {
    studentId:       String!
    studentName:     String!
    studentEmail:    String!
    status:          String!
    questionCount:   Int!
    lecturesEngaged: Int!
    joinedAt:        String!
    firstActivity:   String
    lastActivity:    String
    # One page of questions (newest first); questionCount is the total.
    questions:       [JourneyQuestion!]!
    hasMoreQuestions: Boolean!
    byLecture:       [LectureEngagement!]!
  }

  # ── Content Gap ────────────────────────────────────────
  # One unanswered question, with how many students asked it.
  type MissedQuestion {
    question:    String!
    askedCount:  Int!
    lastAskedAt: String!
  }

  type LectureGapAnalysis {
    lectureId:         Int!
    lectureTitle:      String!
    # Every lecture belongs to exactly one course, so these are never null.
    courseId:          Int!
    courseTitle:       String!
    # Everything asked in the window, and the part of it the request log
    # covers. analysed < asked for a lecture used before logging began.
    questionsAsked:    Int!
    questionsAnalysed: Int!
    unanswered:        Int!
    # How many different questions need writing: the unit of work.
    questionsToAnswer: Int!
    # How many times those questions were asked, across all students.
    missingMaterial:   Int!
    # Nothing in the lecture resembled the question: off topic, not a gap.
    offTopic:          Int!
    # Nothing published yet: a setup problem, not a content gap.
    noMaterial:        Int!
    status:            String!
    missedQuestions:   [MissedQuestion!]!
    windowDays:        Int!
  }

  type DayActivity {
    day:   String!
    date:  String!
    count: Int!
  }

  type LectureActivity {
    lectureId:    Int!
    lectureTitle: String!
    count:        Int!
  }

  type RecentStudentQuestion {
    question:     String!
    lectureTitle: String!
    createdAt:    String!
  }

  # One of the signed-in student's own questions. No student name or email:
  # a student only ever reads their own rows through this type.
  type MyQuestion {
    id:           Int!
    question:     String!
    lectureId:    Int!
    lectureTitle: String!
    createdAt:    String!
  }

  type MyQuestionPage {
    items:   [MyQuestion!]!
    total:   Int!
    hasMore: Boolean!
  }

  # A stored notification for one student. type is 'LECTURE_ADDED' or
  # 'TUTOR_READY'; it is text rather than an enum so a new kind needs no
  # migration, and the UI falls back to a neutral icon for anything unknown.
  type Notification {
    id:        Int!
    type:      String!
    title:     String!
    body:      String!
    lectureId: Int
    read:      Boolean!
    createdAt: String!
  }

  type NotificationPage {
    items:   [Notification!]!
    total:   Int!
    unread:  Int!
    hasMore: Boolean!
  }

  type StudentStats {
    totalQuestions:         Int!
    totalSessions:          Int!
    lecturesEngaged:        Int!
    totalAvailableLectures: Int!
    lastActive:             String
    memberSince:            String
    learningStreak:         Int!
    mostAskedTopic:         String
    activityBadge:          String!
    thisWeekQuestions:      Int!
    lastWeekQuestions:      Int!
    weeklyActivity:         [DayActivity!]!
    lectureBreakdown:       [LectureActivity!]!
    peakHour:               Int
  }

  # ── Queries ───────────────────────────────────────────

  type PracticeQuestion {
    id: Int!
    lectureId: Int!
    lectureTitle: String!
    category: String!
    question: String!
    options: [String!]!
    position: Int!
    selectedIndex: Int
    correctIndex: Int
    isCorrect: Boolean
    explanation: String
    source: String
  }
  type PracticeLectureBreakdown {
    lectureId: Int!
    lectureTitle: String!
    total: Int!
    correct: Int!
    incorrect: Int!
    recommendation: String!
  }
  type PracticeQuiz {
    id: Int!
    courseId: Int!
    lectureIds: [Int!]!
    status: String!
    total: Int!
    correct: Int
    percent: Int
    createdAt: String!
    submittedAt: String
    questions: [PracticeQuestion!]!
    breakdown: [PracticeLectureBreakdown!]!
  }
  type PracticeQuizHistory {
    id: Int!
    courseId: Int!
    status: String!
    total: Int!
    correct: Int
    percent: Int
    createdAt: String!
    submittedAt: String
  }
  type PracticeLectureProgress {
    lectureId: Int!
    lectureTitle: String!
    total: Int!
    correct: Int!
    percent: Int!
  }
  type PracticeProgress {
    attempts: Int!
    answered: Int!
    correct: Int!
    percent: Int!
    lectures: [PracticeLectureProgress!]!
  }
  input PracticeAnswerInput { questionId: Int!, selectedIndex: Int! }

  type Query {
    myStats: StudentStats!
    myPracticeQuiz(id: Int!): PracticeQuiz!
    myPracticeQuizzes(courseId: Int): [PracticeQuizHistory!]!
    myPracticeProgress(courseId: Int): PracticeProgress!
    # The signed-in user's own notifications, newest first.
    # limit defaults to 10 and is capped at 50.
    myNotifications(limit: Int, offset: Int): NotificationPage!
    # The signed-in student's own questions, newest first.
    # limit defaults to 10 and is capped at 50.
    myRecentQuestions(limit: Int, offset: Int): MyQuestionPage!
    # includeArchived is honoured for admins only.
    courses(includeArchived: Boolean):  [Course!]!
    course(id: String!):              Course!
    # includeArchived is honoured for admins only.
    lectures(courseId: Int, includeArchived: Boolean): [Lecture!]!
    courseLectureDetails(courseId: Int!): [CourseLectureDetail!]!
    # How many questions students have asked about a lecture (admin only).
    lectureQuestionCount(id: String!): Int!
    lecture(id: String!):            Lecture!
    chatSessions(lectureId: Int!):                                            [ChatSession!]!
    sessionHistory(sessionId: Int!):                                          [ChatHistoryEntry!]!
    chatHistory(lectureId: Int!):                                            [ChatHistoryEntry!]!
    paginatedChatHistory(lectureId: Int!, limit: Int!, offset: Int!):        ChatHistoryPage!
    searchChatHistory(lectureId: Int!, query: String!):                      [ChatHistoryEntry!]!
    analyticsSummary:                AnalyticsSummary!
    answerFeedbackCounts(lectureId: Int): AnswerFeedbackCounts!
    questionsPerLecture:             [QuestionPerLecture!]!
    # Newest first. limit defaults to 10 and is capped at 100.
    recentQuestions(limit: Int):     [RecentQuestion!]!
    # One page (limit capped at 200), filtered by question/student-name text and lecture.
    recentQuestionsPage(limit: Int!, offset: Int!, search: String, lectureId: Int, courseId: Int): RecentQuestionPage!
    lectureStatusList:               [LectureStatusEntry!]!
    # Paged (AD6): limit default 25, at most 100.
    registeredStudents(limit: Int, offset: Int, search: String, status: String): StudentPage!
    """Order: JOINED_DESC (default) or JOINED_ASC."""
    allUsers(limit: Int, offset: Int, search: String, role: String, sort: String): UserPage!
    # Invitations sent to people who do not have an account yet.
    adminInvitations:                [AdminInvitation!]!
    lectureChunks(lectureId: Int!, limit: Int, offset: Int, search: String): QnaChunkPage!
    lectureAgentDetails:             [LectureAgentDetail!]!
    studentJourney(id: String!, limit: Int, offset: Int): StudentJourney!
    # days: 30, 90 or 365. Anything else falls back to 90.
    # courseId narrows to the lectures of one course; omitted means all.
    contentGaps(days: Int, courseId: Int): [LectureGapAnalysis!]!
  }

  # ── Mutations ─────────────────────────────────────────
  type Mutation {
    createPracticeQuiz(courseId: Int!, lectureIds: [Int!]!): PracticeQuiz!
    submitPracticeQuiz(id: Int!, answers: [PracticeAnswerInput!]!): PracticeQuiz!
    requestPasswordReset(input: RequestPasswordResetInput!):      SuccessResponse!
    resendPasswordResetOtp(input: ResendPasswordResetOtpInput!):  SuccessResponse!
    verifyOtp(input: VerifyOtpInput!):                            SuccessResponse!
    resetPassword(input: ResetPasswordInput!):                    SuccessResponse!
    signup(input: SignupInput!):                                  SignupInitiatedPayload!
    resendSignupOtp(input: ResendSignupOtpInput!):                SuccessResponse!
    verifySignupOtp(input: VerifySignupOtpInput!):                SignupVerifyPayload!
    createCourse(input: CreateCourseInput!):                     Course!
    updateCourse(id: String!, input: UpdateCourseInput!):         Course!
    # Withdraw a course from use, keeping its lectures and question history.
    archiveCourse(id: String!):                                   Course!
    restoreCourse(id: String!):                                   Course!
    # Permanent; refused for a course that has any lectures.
    deleteCourse(id: String!):                                    Boolean!
    createLecture(input: CreateLectureInput!):                    Lecture!
    updateLecture(id: String!, input: UpdateLectureInput!):       Lecture!
    # Withdraw a lecture from students, keeping its dataset and history.
    archiveLecture(id: String!):                                  Lecture!
    restoreLecture(id: String!):                                  Lecture!
    deleteLecture(id: String!):                                   Boolean!
    askLectureAgent(input: AskLectureAgentInput!):                ChatAnswerResponse!
    setAnswerFeedback(turnId: Int!, feedback: AnswerFeedback):   AnswerFeedback
    clearChat(lectureId: Int!):                                   SuccessResponse!
    createChatSession(lectureId: Int!):                           ChatSession!
    deleteChatSession(id: Int!):                                  Boolean!
    renameChatSession(id: Int!, title: String!):                  Boolean!
    deleteChatEntry(id: Int!):                                    Boolean!
    renameChatEntry(id: Int!, label: String!):                    Boolean!
    deleteUser(id: String!):                                      Boolean!
    updateUserRole(id: String!, role: String!):                   UserManagementEntry!
    # Give an email address the admin role. If it already has an account the
    # role is applied now; if not, the address is invited and becomes an admin
    # when it signs up.
    inviteAdmin(email: String!):                                  AdminInviteResult!
    revokeAdminInvitation(id: Int!):                              Boolean!
    updateAdminProfile(name: String, currentPassword: String, newPassword: String): AuthUserPayload!
      # Marks the caller's notifications read. With no ids, marks all of them.
    # Returns the refreshed first page so the bell needs no second request.
    markNotificationsRead(ids: [Int!]): NotificationPage!
}
`;
