// Puku has no website of its own, so its policies are the pages in the repository.
const DOCUMENTS_URL = "https://github.com/Mans230/puku/blob/main";

export const LEGAL_URL = `${DOCUMENTS_URL}/docs/user/privacy.md`;

const ALLOWED_LEGAL_DOCUMENT_URLS = [LEGAL_URL, `${DOCUMENTS_URL}/LICENSE`] as const;

function webDocumentIdentity(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;

    const pathname = url.pathname.replace(/\/+$/, "") || "/";
    return `${url.origin}${pathname}`;
  } catch {
    return null;
  }
}

const ALLOWED_LEGAL_DOCUMENT_IDENTITIES = new Set(
  ALLOWED_LEGAL_DOCUMENT_URLS.map(webDocumentIdentity).filter(
    (value): value is string => value !== null,
  ),
);

export function isLegalDocumentUrl(value: string): boolean {
  const identity = webDocumentIdentity(value);
  return identity !== null && ALLOWED_LEGAL_DOCUMENT_IDENTITIES.has(identity);
}
