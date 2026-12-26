import { z } from 'zod';
import ApiError from './ApiError.ts';
import { positiveInteger } from './index.ts';

export const BLOG_SLUG = /^(en|es)\/[a-z0-9]+(?:-[a-z0-9]+)*$/;
type BlogLanguage = 'en' | 'es';
type BlogStatus = 'draft' | 'published';
type BlogSort = 'slug' | 'publishedAt';
type BlogAdminSort = 'updatedAt' | 'publishedAt' | 'createdAt' | 'slug';

const invalid = () => new ApiError(400, 'INVALID_BLOG_INPUT', 'Invalid blog input');

const nonEmptyText = (max: number) =>
  z
    .string()
    .max(max)
    .refine((v) => v.trim().length > 0);
const optionalEmptyText = (max: number) => z.string().max(max);

export function blogImage(value: unknown): boolean {
  // eslint-disable-next-line no-control-regex
  if (typeof value !== 'string' || value.length > 2048 || /[\s\x00-\x1f\\]/.test(value)) return false;
  if (/^\/blog-assets\/[a-zA-Z0-9/_-]+\.(png|jpe?g|webp|gif)$/.test(value) && !value.includes('//')) return true;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch {
    return false;
  }
}

export function blogDate(value: unknown): boolean {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z)?$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value.slice(0, 10);
}

const slugSchema = z.string().max(200).regex(BLOG_SLUG);
const idSchema = z.string().regex(/^[a-f0-9]{24}$/);

const blogBaseObject = z.object({
  slug: slugSchema,
  title: nonEmptyText(300),
  author: optionalEmptyText(200),
  anonymous: z.boolean(),
  excerpt: optionalEmptyText(1000),
  content: nonEmptyText(80000),
  coverImage: z.string().refine(blogImage),
  categories: z
    .array(nonEmptyText(80))
    .max(20)
    .refine((items) => new Set(items).size === items.length),
  language: z.enum(['en', 'es']),
  status: z.enum(['draft', 'published']),
  publishedAt: z.string().refine(blogDate),
  displayDate: nonEmptyText(40),
});

const blogCreateSchema = blogBaseObject
  .partial({
    author: true,
    anonymous: true,
    excerpt: true,
    categories: true,
    status: true,
    publishedAt: true,
    displayDate: true,
  })
  .strict()
  .refine((data) => data.slug.startsWith(`${data.language}/`));

const blogPatchSchema = blogBaseObject
  .partial()
  .strict()
  .refine((data) => Object.keys(data).length > 0)
  .refine((data) => !data.slug || !data.language || data.slug.startsWith(`${data.language}/`));

export type BlogPostInput = z.infer<typeof blogCreateSchema>;
export type BlogPostPatch = z.infer<typeof blogPatchSchema>;

export interface PreparedBlogPost extends BlogPostInput {
  status: BlogStatus;
  author: string;
  anonymous: boolean;
  categories: string[];
  excerpt: string;
  readingMinutes: number;
}

export interface BlogListQuery {
  language?: BlogLanguage;
  category?: string;
  page: number;
  limit: number;
  sort: BlogSort;
}

export interface BlogAdminListQuery {
  language?: BlogLanguage;
  category?: string;
  page: number;
  limit: number;
  sort: BlogAdminSort;
  status?: BlogStatus;
}

export function blogSlug(value: unknown): string {
  const parsed = slugSchema.safeParse(value);
  if (!parsed.success) throw invalid();
  return parsed.data;
}

export function blogId(value: unknown): string {
  const parsed = idSchema.safeParse(value);
  if (!parsed.success) throw invalid();
  return parsed.data;
}

/** Strict allowlist. Mongo operators and server-owned fields are never accepted. */
export function blogInput(body: unknown, partial?: false): BlogPostInput;
export function blogInput(body: unknown, partial: true): BlogPostPatch;
export function blogInput(body: unknown, partial = false): BlogPostInput | BlogPostPatch {
  const parsed = (partial ? blogPatchSchema : blogCreateSchema).safeParse(body);
  if (!parsed.success) throw invalid();
  return parsed.data;
}

const publicQuerySchema = z
  .object({
    language: z.enum(['en', 'es']).optional(),
    category: nonEmptyText(80).optional(),
    page: z.unknown().optional(),
    limit: z.unknown().optional(),
    sort: z.enum(['slug', 'publishedAt']).optional(),
    status: z.literal('published').optional(),
  })
  .strict();

const adminQuerySchema = z
  .object({
    language: z.enum(['en', 'es']).optional(),
    category: nonEmptyText(80).optional(),
    page: z.unknown().optional(),
    limit: z.unknown().optional(),
    sort: z.enum(['updatedAt', 'publishedAt', 'createdAt', 'slug']).optional(),
    status: z.enum(['draft', 'published']).optional(),
  })
  .strict();

export function blogQuery(query: unknown): BlogListQuery {
  const parsed = publicQuerySchema.safeParse(query);
  if (!parsed.success) throw invalid();
  return {
    language: parsed.data.language,
    category: parsed.data.category,
    page: positiveInteger(parsed.data.page, 1, 1000, invalid),
    limit: positiveInteger(parsed.data.limit, 25, 100, invalid),
    sort: parsed.data.sort || 'slug',
  };
}

export function blogAdminQuery(query: unknown): BlogAdminListQuery {
  const parsed = adminQuerySchema.safeParse(query);
  if (!parsed.success) throw invalid();
  return {
    language: parsed.data.language,
    category: parsed.data.category,
    page: positiveInteger(parsed.data.page, 1, 1000, invalid),
    limit: positiveInteger(parsed.data.limit, 25, 100, invalid),
    sort: parsed.data.sort || 'updatedAt',
    status: parsed.data.status,
  };
}

export function articleText(body: string): string {
  return body
    .replace(/```[\s\S]*?```/g, '')
    .replace(/<[^>]*>/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+.*$/gm, '')
    .replace(/[*_`>#]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function preparedPost(data: unknown, now: Date = new Date()): PreparedBlogPost {
  const input = blogInput(data);
  const plain = articleText(input.content);
  return {
    ...input,
    status: input.status || 'draft',
    author: input.author || '',
    anonymous: input.anonymous ?? false,
    categories: input.categories || [],
    excerpt: input.excerpt || plain.slice(0, 400),
    readingMinutes: Math.max(1, Math.ceil(plain.split(/\s+/).length / 200)),
    ...(input.status === 'published' && !input.publishedAt ? { publishedAt: now.toISOString() } : {}),
  };
}
