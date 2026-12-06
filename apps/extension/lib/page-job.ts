// "Pages I visit": the job on the person's tab. Most job pages describe themselves for search engines with a schema.org
// JobPosting in JSON-LD, which is the best source; otherwise the heading and the main text stand in.
import { MAX_PAGE_JOB_CHARS, type PageJobRequest } from '@job-crawler/contracts';

/** What the injected reader brings back from the page. Plain data: the reader runs in the page, without imports. */
export interface RawPage {
  url: string;
  title: string;
  heading: string;
  siteName: string;
  /** The contents of each `<script type="application/ld+json">`. */
  ldJson: string[];
  /** The page's main text. */
  text: string;
  /** A password field shows: a sign-in page, not the job. */
  signIn?: boolean;
}

/** Runs in the page (scripting.executeScript `func`), so it uses nothing from outside itself. */
export function readPage(): RawPage {
  const main = document.querySelector('main, [role="main"], article') ?? document.body;
  return {
    url: location.href,
    title: document.title,
    heading: document.querySelector('h1')?.textContent ?? '',
    siteName: document.querySelector<HTMLMetaElement>('meta[property="og:site_name"]')?.content ?? '',
    ldJson: [...document.querySelectorAll('script[type="application/ld+json"]')].map((s) => s.textContent ?? ''),
    text: (main as HTMLElement).innerText ?? '',
    signIn: [...document.querySelectorAll('input[type="password"]')].some((el) => el.getClientRects().length > 0),
  };
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null;
const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** Every object in a JSON-LD document, through arrays and @graph. */
function* nodes(value: unknown): Generator<Json> {
  if (Array.isArray(value)) for (const item of value) yield* nodes(item);
  else if (isObject(value)) {
    yield value;
    if ('@graph' in value) yield* nodes(value['@graph']);
  }
}

const isJobPosting = (node: Json) => {
  const type = node['@type'];
  return Array.isArray(type) ? type.includes('JobPosting') : type === 'JobPosting';
};

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** HTML in a JSON-LD description, as text: blocks become lines, tags go, entities are decoded. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|li|div|h[1-6]|tr|ul|ol)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, code: string) =>
      code[0] === '#'
        ? String.fromCodePoint(code[1]?.toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : Number(code.slice(1)))
        : (ENTITIES[code.toLowerCase()] ?? entity),
    )
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n');
}

function placeOf(location: unknown): string {
  for (const node of nodes(location)) {
    const address = isObject(node['address']) ? node['address'] : node;
    const parts = [address['addressLocality'], address['addressRegion'], address['addressCountry']]
      .map((part) => (isObject(part) ? str(part['name']) : str(part)))
      .filter(Boolean);
    if (parts.length) return [...new Set(parts)].join(', ');
  }
  return '';
}

const tidy = (text: string, most: number) => text.replace(/\s+\n/g, '\n').trim().slice(0, most);

/** The job on the page, or null when there is nothing that reads as one. */
export function pageJob(raw: RawPage): PageJobRequest | null {
  let posting: Json | undefined;
  for (const text of raw.ldJson) {
    try {
      posting = [...nodes(JSON.parse(text))].find(isJobPosting);
    } catch {
      // A page's broken JSON-LD is no reason to fail: the heading and text remain.
    }
    if (posting) break;
  }

  if (posting) {
    const organisation = posting['hiringOrganization'];
    const remote = str(posting['jobLocationType']) === 'TELECOMMUTE';
    const place = placeOf(posting['jobLocation']);
    const title = tidy(str(posting['title']), 300);
    const description = tidy(htmlToText(str(posting['description'])), MAX_PAGE_JOB_CHARS);
    if (title && description) {
      return {
        url: raw.url,
        title,
        company: tidy(isObject(organisation) ? str(organisation['name']) : str(organisation), 300),
        location: tidy(remote ? [place, 'Remote'].filter(Boolean).join(' · ') : place, 300),
        description,
      };
    }
  }

  const title = tidy(raw.heading || raw.title, 300);
  const description = tidy(raw.text, MAX_PAGE_JOB_CHARS);
  if (!title || !description) return null;
  return { url: raw.url, title, company: tidy(raw.siteName, 300), location: '', description };
}
