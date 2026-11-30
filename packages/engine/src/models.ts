import { VoyageEmbedder, type Embedder } from './embeddings';
import { JiraCloudClient } from './tickets/jira';
import type { TicketReader, TicketWriter } from './tickets/types';
import { OpenAiLlm, type StructuredLlm } from './llm';

export interface ModelSettings {
  OPENAI_API_KEY?: string | undefined;
  OPENAI_MODEL: string;
  LLM_TIMEOUT_MS: number;
  VOYAGE_API_KEY?: string | undefined;
  VOYAGE_MODEL: string;
  JIRA_BASE_URL?: string | undefined;
  ATLASSIAN_EMAIL?: string | undefined;
  ATLASSIAN_ACCESS_TOKEN?: string | undefined;
  /** Comma-separated project keys the employee may read, e.g. "PF". Empty: all. */
  JIRA_PROJECTS?: string | undefined;
  /** Let employees change tickets (comment, move, take). */
  JIRA_ACTIONS_ENABLED?: boolean;
}

/** The language model and embedder from settings; each is null until its key is set. */
export function createModels(settings: ModelSettings): {
  llm: StructuredLlm | null;
  embedder: Embedder | null;
  /** The ticket tracker (Jira today), read-only; null when not configured. */
  tickets: TicketReader | null;
  /** Changing tickets and reading their activity; only when JIRA_ACTIONS_ENABLED is on. */
  ticketWriter: TicketWriter | null;
} {
  const jira =
    settings.JIRA_BASE_URL && settings.ATLASSIAN_EMAIL && settings.ATLASSIAN_ACCESS_TOKEN
      ? new JiraCloudClient({
          baseUrl: settings.JIRA_BASE_URL,
          email: settings.ATLASSIAN_EMAIL,
          apiToken: settings.ATLASSIAN_ACCESS_TOKEN,
          projects: (settings.JIRA_PROJECTS ?? '').split(','),
        })
      : null;
  return {
    llm: settings.OPENAI_API_KEY
      ? new OpenAiLlm({
          apiKey: settings.OPENAI_API_KEY,
          model: settings.OPENAI_MODEL,
          timeoutMs: settings.LLM_TIMEOUT_MS,
        })
      : null,
    embedder: settings.VOYAGE_API_KEY
      ? new VoyageEmbedder({ apiKey: settings.VOYAGE_API_KEY, model: settings.VOYAGE_MODEL })
      : null,
    tickets: jira,
    ticketWriter: jira && settings.JIRA_ACTIONS_ENABLED ? jira : null,
  };
}
