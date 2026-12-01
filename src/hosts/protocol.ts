// Only emitted by an authenticated worker after it confirms no durable task exists.
export class SubmissionRejectedError extends Error {}
