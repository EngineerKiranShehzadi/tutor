import { gql } from '@apollo/client';

// ── Session queries ───────────────────────────────────────────

export const CHAT_SESSIONS_QUERY = gql`
  query ChatSessions($lectureId: Int!) {
    chatSessions(lectureId: $lectureId) {
      id
      title
      messageCount
      firstQuestion
      createdAt
      updatedAt
    }
  }
`;

export const SESSION_HISTORY_QUERY = gql`
  query SessionHistory($sessionId: Int!) {
    sessionHistory(sessionId: $sessionId) {
      id
      question
      answer
      answerFeedback
      sources {
        id
        lectureId
        locator
      }
      createdAt
    }
  }
`;

// ── Session mutations ─────────────────────────────────────────

export const SET_ANSWER_FEEDBACK_MUTATION = gql`
  mutation SetAnswerFeedback($turnId: Int!, $feedback: AnswerFeedback) {
    setAnswerFeedback(turnId: $turnId, feedback: $feedback)
  }
`;

export const CREATE_CHAT_SESSION_MUTATION = gql`
  mutation CreateChatSession($lectureId: Int!) {
    createChatSession(lectureId: $lectureId) {
      id
      title
      messageCount
      firstQuestion
      createdAt
      updatedAt
    }
  }
`;

export const DELETE_CHAT_SESSION_MUTATION = gql`
  mutation DeleteChatSession($id: Int!) {
    deleteChatSession(id: $id)
  }
`;

export const RENAME_CHAT_SESSION_MUTATION = gql`
  mutation RenameChatSession($id: Int!, $title: String!) {
    renameChatSession(id: $id, title: $title)
  }
`;

// ── Core AI mutation (sessionId now required) ─────────────────

export const ASK_LECTURE_AGENT_MUTATION = gql`
  mutation AskLectureAgent($input: AskLectureAgentInput!) {
    askLectureAgent(input: $input) {
      answer
      turnId
      sources {
        id
        lectureId
        locator
      }
    }
  }
`;

// ── Legacy (kept for ChatDrawer backward compat) ──────────────

export const CLEAR_CHAT_MUTATION = gql`
  mutation ClearChat($lectureId: Int!) {
    clearChat(lectureId: $lectureId) {
      success
      message
    }
  }
`;

export const CHAT_HISTORY_QUERY = gql`
  query ChatHistory($lectureId: Int!) {
    chatHistory(lectureId: $lectureId) {
      id
      question
      answer
      sources {
        id
        lectureId
        locator
      }
      createdAt
    }
  }
`;

export const DELETE_CHAT_ENTRY_MUTATION = gql`
  mutation DeleteChatEntry($id: Int!) {
    deleteChatEntry(id: $id)
  }
`;

export const RENAME_CHAT_ENTRY_MUTATION = gql`
  mutation RenameChatEntry($id: Int!, $label: String!) {
    renameChatEntry(id: $id, label: $label)
  }
`;

export const PAGINATED_CHAT_HISTORY_QUERY = gql`
  query PaginatedChatHistory($lectureId: Int!, $limit: Int!, $offset: Int!) {
    paginatedChatHistory(lectureId: $lectureId, limit: $limit, offset: $offset) {
      entries {
        id
        question
        answer
        createdAt
        displayLabel
      }
      total
      hasMore
    }
  }
`;

export const SEARCH_CHAT_HISTORY_QUERY = gql`
  query SearchChatHistory($lectureId: Int!, $query: String!) {
    searchChatHistory(lectureId: $lectureId, query: $query) {
      id
      question
      answer
      createdAt
      displayLabel
    }
  }
`;
