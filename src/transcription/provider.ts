export interface TranscribeRequest {
  audioPath: string;
  /** e.g. "wav" */
  format: string;
  /** BCP-47 recognition hint from the campaign; it biases but does not lock language detection. */
  language?: string;
}

/** One diarized phrase as returned by a speaker-aware ASR model. `speaker` is a per-request index (0, 1, 2...), never a name. */
export interface TranscriptSegment {
  start: number;
  end: number;
  text: string;
  speaker?: number;
}

export interface TranscribeResult {
  /**
   * Transcript text as the analyst LLM should read it. Speaker-aware
   * providers return it already formatted as one line per turn
   * (`[mm:ss] Speaker N: ...`, see formatDiarizedTranscript); plain
   * providers return the raw text.
   */
  text: string;
  /** Raw diarized segments when the provider produced them (persisted next to the .txt for later inspection). */
  segments?: TranscriptSegment[];
  /** Model id actually used for this call, for cost-capture logging at the chunk-processor call site. Optional so existing test fakes remain valid. */
  model?: string;
  /** Provider's real billed `usage.cost` for this call, USD. `null` = the provider didn't report a cost (unknown), never a price-list estimate. Optional so existing test fakes remain valid. */
  costUsd?: number | null;
}

export interface TranscriptionProvider {
  transcribe(request: TranscribeRequest): Promise<TranscribeResult>;
}
