export interface UiHygieneViolation {
  readonly filePath: string;
  readonly line: number;
  readonly ruleId: string;
  readonly snippet: string;
  readonly message: string;
}

export function scanRendererUiHygiene(
  source: string,
  filePath?: string,
): UiHygieneViolation[];

export function checkFeaturesDirectory(dir?: string): UiHygieneViolation[];
