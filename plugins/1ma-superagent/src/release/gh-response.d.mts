export function splitIncluded(
  stdout: string,
): { httpStatus: number; body: string; headers: Record<string, string> } | null;
export function responseMessage(body: string): string;
