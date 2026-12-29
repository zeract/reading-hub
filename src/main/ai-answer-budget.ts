import { limitAiText } from "../shared/ai-input";
import { MAX_AI_ANSWER_LENGTH } from "../shared/types";

export function truncateAiAnswer(text: string, limit = MAX_AI_ANSWER_LENGTH): string {
  return limitAiText(text, limit);
}

/** Count the original prefix, including a code unit omitted at the boundary. */
export class AiAnswerBudget {
  private remaining = MAX_AI_ANSWER_LENGTH;

  take(text: string): string {
    const accepted = truncateAiAnswer(text, this.remaining);
    this.remaining = Math.max(0, this.remaining - text.length);
    return accepted;
  }

  /** Final snapshots can revise a draft and establish a new bounded prefix. */
  reset(snapshot: string): string {
    this.remaining = Math.max(0, MAX_AI_ANSWER_LENGTH - snapshot.length);
    return truncateAiAnswer(snapshot);
  }
}
