import { z } from 'zod';

export const GAMING_CENTER_SLUG_MIN_LENGTH = 2;
export const GAMING_CENTER_SLUG_MAX_LENGTH = 120;

export const GAMING_CENTER_SLUG_PATTERN =
  '^[a-z0-9\\u0621-\\u0628\\u062A-\\u063A\\u0641-\\u0642\\u0644-\\u0648\\u067E\\u0686\\u0698\\u06A9\\u06AF\\u06CC]+(?:-[a-z0-9\\u0621-\\u0628\\u062A-\\u063A\\u0641-\\u0642\\u0644-\\u0648\\u067E\\u0686\\u0698\\u06A9\\u06AF\\u06CC]+)*$';

export const GAMING_CENTER_SLUG_REGEX = new RegExp(GAMING_CENTER_SLUG_PATTERN);

const PERSIAN_DIGITS = '۰۱۲۳۴۵۶۷۸۹';
const ARABIC_INDIC_DIGITS = '٠١٢٣٤٥٦٧٨٩';

const ARABIC_VARIANT_MAP: Record<string, string> = {
  '\u064a': '\u06cc', // ي -> ی
  '\u0649': '\u06cc', // ى -> ی
  '\u0643': '\u06a9', // ك -> ک
  '\u0629': '\u0647', // ة -> ه
  '\u06c0': '\u0647', // ۀ -> ه
  '\u0623': '\u0627', // أ -> ا
  '\u0625': '\u0627', // إ -> ا
};

function normalizePersianSlugChars(input: string): string {
  if (!input || typeof input !== 'string') {
    return '';
  }

  let out = '';
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    const code = ch.charCodeAt(0);

    // Strip Arabic diacritics/tashkeel and tatweel
    if ((code >= 0x064b && code <= 0x065f) || code === 0x0670 || code === 0x0640) {
      continue;
    }

    // ZWNJ / ZWJ -> hyphen
    if (code === 0x200c || code === 0x200d) {
      out += '-';
      continue;
    }

    // Persian / Arabic-Indic digits -> ASCII
    const persianIdx = PERSIAN_DIGITS.indexOf(ch);
    if (persianIdx !== -1) {
      out += String(persianIdx);
      continue;
    }
    const arabicIdx = ARABIC_INDIC_DIGITS.indexOf(ch);
    if (arabicIdx !== -1) {
      out += String(arabicIdx);
      continue;
    }

    if (ARABIC_VARIANT_MAP[ch]) {
      out += ARABIC_VARIANT_MAP[ch];
      continue;
    }

    out += ch;
  }

  return out;
}

const DISALLOWED_SLUG_CHARS_RE =
  /[^a-z0-9\u0621-\u0628\u062A-\u063A\u0641-\u0642\u0644-\u0648\u067E\u0686\u0698\u06A9\u06AF\u06CC]+/g;

export function normalizeGamingCenterSlug(input: string): string {
  const normalized = normalizePersianSlugChars(input).trim().toLowerCase();
  if (!normalized) {
    return '';
  }

  let slug = normalized
    .replace(DISALLOWED_SLUG_CHARS_RE, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');

  if (slug.length > GAMING_CENTER_SLUG_MAX_LENGTH) {
    slug = slug.slice(0, GAMING_CENTER_SLUG_MAX_LENGTH).replace(/-+$/g, '');
  }

  return slug;
}

export function normalizeGamingCenterSlugInput(input: string): string {
  return normalizePersianSlugChars(input).trim().toLowerCase();
}

export const gamingCenterSlugSchema = z
  .string()
  .trim()
  .transform((val) => normalizeGamingCenterSlugInput(val))
  .refine((val) => val.length >= GAMING_CENTER_SLUG_MIN_LENGTH, {
    message: `Slug must be at least ${GAMING_CENTER_SLUG_MIN_LENGTH} characters long`,
  })
  .refine((val) => val.length <= GAMING_CENTER_SLUG_MAX_LENGTH, {
    message: `Slug must be at most ${GAMING_CENTER_SLUG_MAX_LENGTH} characters long`,
  })
  .refine((val) => GAMING_CENTER_SLUG_REGEX.test(val), {
    message: 'Slug can only contain Persian or lowercase English letters, numbers, and single hyphens',
  });

function buildSuffixedSlug(baseSlug: string, suffix: number): string {
  const suffixStr = `-${suffix}`;
  const maxBaseLen = GAMING_CENTER_SLUG_MAX_LENGTH - suffixStr.length;
  const truncatedBase = baseSlug.slice(0, maxBaseLen).replace(/-+$/g, '') || 'center';
  return `${truncatedBase}${suffixStr}`;
}

export async function generateUniqueGamingCenterSlug(
  baseName: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tx: any,
  options?: { excludeGamingCenterId?: string }
): Promise<string> {
  const rawBase = normalizeGamingCenterSlug(baseName);
  const baseSlug = rawBase.length >= GAMING_CENTER_SLUG_MIN_LENGTH ? rawBase : 'center';
  const excludeId = options?.excludeGamingCenterId;

  if (typeof tx?.gamingCenter?.findMany === 'function') {
    const [centerRows, historyRows] = await Promise.all([
      tx.gamingCenter.findMany({
        where: {
          ...(excludeId ? { id: { not: excludeId } } : {}),
          OR: [{ slug: baseSlug }, { slug: { startsWith: `${baseSlug}-` } }],
        },
        select: { slug: true },
      }) as Promise<Array<{ slug: string }>>,
      typeof tx?.gamingCenterSlugHistory?.findMany === 'function'
        ? (tx.gamingCenterSlugHistory.findMany({
            where: {
              OR: [{ slug: baseSlug }, { slug: { startsWith: `${baseSlug}-` } }],
            },
            select: { slug: true },
          }) as Promise<Array<{ slug: string }>>)
        : Promise.resolve([] as Array<{ slug: string }>),
    ]);

    const taken = new Set<string>([
      ...centerRows.map((r) => r.slug),
      ...historyRows.map((r) => r.slug),
    ]);

    if (!taken.has(baseSlug)) {
      return baseSlug;
    }

    let suffix = 2;
    while (true) {
      const candidate = buildSuffixedSlug(baseSlug, suffix);
      if (!taken.has(candidate)) {
        return candidate;
      }
      suffix += 1;
    }
  }

  // Fallback path for unit tests with partial Prisma mocks
  const probeTaken = async (candidate: string): Promise<boolean> => {
    let existingCenter: { id?: string } | null = null;
    if (typeof tx?.gamingCenter?.findUnique === 'function') {
      existingCenter = await tx.gamingCenter.findUnique({
        where: { slug: candidate },
        select: { id: true },
      });
    } else if (typeof tx?.gamingCenter?.findFirst === 'function') {
      existingCenter = await tx.gamingCenter.findFirst({
        where: { slug: candidate },
        select: { id: true },
      });
    }
    if (existingCenter && (!excludeId || existingCenter.id !== excludeId)) {
      return true;
    }

    if (typeof tx?.gamingCenterSlugHistory?.findUnique === 'function') {
      const existingHistory = await tx.gamingCenterSlugHistory.findUnique({
        where: { slug: candidate },
        select: { gamingCenterId: true },
      });
      if (existingHistory) {
        return true;
      }
    }

    return false;
  };

  if (!(await probeTaken(baseSlug))) {
    return baseSlug;
  }

  for (let suffix = 2; suffix <= 1000; suffix++) {
    const candidate = buildSuffixedSlug(baseSlug, suffix);
    if (!(await probeTaken(candidate))) {
      return candidate;
    }
  }

  return buildSuffixedSlug(baseSlug, Date.now());
}

export async function recordGamingCenterSlugChange(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  client: any,
  gamingCenterId: string,
  oldSlug: string,
  newSlug: string
): Promise<void> {
  if (!oldSlug || !newSlug || oldSlug === newSlug) {
    return;
  }

  if (typeof client?.gamingCenterSlugHistory?.deleteMany === 'function') {
    await Promise.resolve(
      client.gamingCenterSlugHistory.deleteMany({
        where: { slug: newSlug },
      })
    ).catch(() => null);
  }

  if (typeof client?.gamingCenterSlugHistory?.upsert === 'function') {
    await Promise.resolve(
      client.gamingCenterSlugHistory.upsert({
        where: { slug: oldSlug },
        update: { gamingCenterId },
        create: {
          gamingCenterId,
          slug: oldSlug,
        },
      })
    ).catch(() => null);
  }
}
