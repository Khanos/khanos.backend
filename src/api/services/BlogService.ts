import type { Logger } from '../../../logger.ts';
import BlogPostModel from '../models/BlogPostModel.ts';
import ApiError from '../utils/ApiError.ts';
import { blogInput, preparedPost, type BlogAdminListQuery, type BlogListQuery } from '../utils/blog.ts';
import { runMongoOperation } from '../utils/mongo.ts';

interface BlogPostDto {
  id: string;
  slug?: string;
  title?: string;
  author?: string;
  anonymous?: boolean;
  excerpt?: string;
  coverImage?: string;
  categories?: string[];
  language?: string;
  status?: string;
  publishedAt?: Date | string;
  displayDate?: string;
  readingMinutes?: number;
  createdAt?: Date | string;
  updatedAt?: Date | string;
  content?: string;
}

interface BlogListResponse {
  data: BlogPostDto[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    pages: number;
  };
}

export interface BlogService {
  list(query: BlogListQuery): Promise<BlogListResponse>;
  listAdmin(query: BlogAdminListQuery): Promise<BlogListResponse>;
  getAdmin(id: string): Promise<BlogPostDto>;
  get(slug: string): Promise<BlogPostDto>;
  create(input: unknown): Promise<BlogPostDto>;
  update(id: string, input: unknown): Promise<BlogPostDto>;
  delete(id: string): Promise<{ id: string }>;
}

const missing = () => new ApiError(404, 'BLOG_NOT_FOUND', 'Blog post not found');

function postDto(record: Record<string, unknown>, detail = false): BlogPostDto {
  const keys = [
    'slug',
    'title',
    'author',
    'anonymous',
    'excerpt',
    'coverImage',
    'categories',
    'language',
    'status',
    'publishedAt',
    'displayDate',
    'readingMinutes',
    'createdAt',
    'updatedAt',
  ];
  const summary = Object.fromEntries(keys.filter((key) => record[key] !== undefined).map((key) => [key, record[key]]));
  return { id: String(record._id), ...summary, ...(detail ? { content: record.content as string } : {}) };
}

function mapBlogError(error: unknown): ApiError | undefined {
  const err = error as { code?: unknown; name?: unknown } | null | undefined;
  if (err?.code === 11000) return new ApiError(409, 'DUPLICATE_BLOG_SLUG', 'Blog slug already exists');
  if (err?.name === 'ValidationError') return new ApiError(400, 'INVALID_BLOG_INPUT', 'Invalid blog input');
  return undefined;
}

export function createBlogService({
  model = BlogPostModel,
  now = () => new Date(),
  log = () => {},
}: {
  model?: typeof BlogPostModel;
  now?: () => Date;
  log?: Logger;
} = {}): BlogService {
  const database = <T>(operation: string, work: () => Promise<T>) =>
    runMongoOperation(log, operation, work, mapBlogError);
  const published = () => ({ status: 'published', publishedAt: { $lte: now() } });

  async function listPosts(
    { language, category, page, limit, sort }: BlogListQuery | BlogAdminListQuery,
    visibility: Record<string, unknown>,
    operation: string,
  ): Promise<BlogListResponse> {
    const filter = { ...visibility, ...(language ? { language } : {}), ...(category ? { categories: category } : {}) };
    return database(operation, async () => {
      const [records, total] = await Promise.all([
        model
          .find(filter, { content: 0, __v: 0 })
          .collation({ locale: 'simple' })
          .sort(sort === 'slug' ? { slug: 1 } : { [sort]: -1, slug: 1 })
          .skip((page - 1) * limit)
          .limit(limit)
          .lean(),
        model.countDocuments(filter),
      ]);
      return {
        data: records.map((record) => postDto(record as unknown as Record<string, unknown>)),
        pagination: { page, limit, total, pages: Math.ceil(total / limit) },
      };
    });
  }

  return {
    async list(query) {
      return listPosts(query, published(), 'blog_list');
    },
    async listAdmin(query) {
      return listPosts(query, query.status ? { status: query.status } : {}, 'blog_admin_list');
    },
    async getAdmin(id) {
      return database('blog_admin_lookup', async () => {
        const record = await model.findById(id).lean();
        if (!record) throw missing();
        return postDto(record as unknown as Record<string, unknown>, true);
      });
    },
    async get(slug) {
      return database('blog_lookup', async () => {
        const record = await model
          .findOne({ slug, ...published() } as Record<string, unknown>)
          .collation({ locale: 'simple' })
          .lean();
        if (!record) throw missing();
        return postDto(record as unknown as Record<string, unknown>, true);
      });
    },
    async create(input) {
      const data = preparedPost(input, now());
      return database('blog_create', async () =>
        postDto((await model.create(data as never)).toObject() as unknown as Record<string, unknown>, true),
      );
    },
    async update(id, input) {
      const patch = blogInput(input, true);
      return database('blog_update', async () => {
        const existing = (await model.findById(id).lean()) as Record<string, unknown> | null;
        if (!existing) throw missing();
        const editable: Record<string, unknown> = { ...existing };
        for (const key of ['_id', '__v', 'createdAt', 'updatedAt', 'readingMinutes']) delete editable[key];
        // Recompute excerpts only if the caller changed content without supplying one.
        if ('content' in patch && !('excerpt' in patch)) delete editable.excerpt;
        if (editable.publishedAt instanceof Date) editable.publishedAt = editable.publishedAt.toISOString();
        const data = preparedPost({ ...editable, ...patch }, now()) as unknown as Record<string, unknown>;
        const updates: Record<string, unknown> = Object.fromEntries(Object.keys(patch).map((key) => [key, data[key]]));
        if ('content' in patch) {
          updates.excerpt = data.excerpt;
          updates.readingMinutes = data.readingMinutes;
        }
        if (!existing.publishedAt && data.publishedAt) updates.publishedAt = data.publishedAt;
        const record = await model
          .findByIdAndUpdate(id, { $set: updates }, { returnDocument: 'after', runValidators: true })
          .lean();
        if (!record) throw missing();
        return postDto(record as unknown as Record<string, unknown>, true);
      });
    },
    async delete(id) {
      return database('blog_delete', async () => {
        const record = await model.findByIdAndDelete(id).lean();
        if (!record) throw missing();
        return { id: String(record._id) };
      });
    },
  };
}
