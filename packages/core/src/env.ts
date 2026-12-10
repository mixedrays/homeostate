// Declared here so that core needs no Node types; bundlers replace `process.env.NODE_ENV`.
declare const process: { env: { NODE_ENV?: string } };

// Likewise, as the ES libs have no `console`.
declare const console: {
  error: (...data: unknown[]) => void;
  warn: (...data: unknown[]) => void;
};

const isProduction = (): boolean => {
  try {
    return process.env.NODE_ENV === "production";
  } catch {
    // No bundler replaced it, and `process` does not exist outside Node.
    return false;
  }
};

export const logError = (message: string, error: unknown): void => {
  console.error(`[homeostate] ${message}`, error);
};

export const warnInDevelopment = (message: string): void => {
  if (!isProduction()) console.warn(`[homeostate] ${message}`);
};
