import { randomInt } from 'node:crypto';
import type { Logger } from '../../../logger.ts';
import UrlModel from '../models/UrlModel.ts';
import ApiError from '../utils/ApiError.ts';
import { validateUrl } from '../utils/index.ts';
import { runMongoOperation } from '../utils/mongo.ts';

interface UrlRecord {
  _id: unknown;
  original_url: string;
  short_url: number;
  creation_date: Date | string;
}

interface UrlListResponse {
  error: false;
  message: string;
  data: UrlRecord[];
  pagination: {
    limit: number;
    next: string | null;
  };
}

export interface UrlService {
  create(original_url: unknown): Promise<UrlRecord>;
  getUrl(short_url: number): Promise<UrlRecord>;
  deleteShortUrl(short_url: number): Promise<UrlRecord>;
  getUrlList(options: { limit: number; after?: string }): Promise<UrlListResponse>;
}

const PROJECTION = { _id: 1, original_url: 1, short_url: 1, creation_date: 1 };
// 2^47 numeric codes fit exactly in JS/BSON numbers and preserve numeric clients.
const allocateCode = () => randomInt(2 ** 47) + 2 ** 47;

export function createUrlService({
  model = UrlModel,
  generateCode = allocateCode,
  log = () => {},
}: {
  model?: typeof UrlModel;
  generateCode?: () => number;
  log?: Logger;
} = {}): UrlService {
  const database = <T>(operation: string, work: () => Promise<T>) => runMongoOperation(log, operation, work);
  const original = (value: string) =>
    model
      .findOne({ original_url: value }, PROJECTION)
      .collation({ locale: 'simple' })
      .lean() as Promise<UrlRecord | null>;

  return {
    // Exact global reuse matches the previous intended policy; no canonicalization.
    async create(original_url) {
      if (!validateUrl(original_url)) throw new ApiError(400, 'INVALID_URL', 'Invalid URL');
      const validUrl = original_url as string;
      return database('create', async () => {
        const existing = await original(validUrl);
        if (existing) return existing;
        for (let attempt = 0; attempt < 5; attempt++) {
          try {
            const record = await model.create({ original_url: validUrl, short_url: generateCode() });
            return {
              _id: record._id,
              original_url: record.original_url,
              short_url: record.short_url,
              creation_date: record.creation_date,
            };
          } catch (error) {
            if ((error as { code?: unknown } | null | undefined)?.code !== 11000) throw error;
            // A competing request may have won the original URL index; code
            // collisions retry with a fresh code. Neither case overwrites a link.
            const winner = await original(validUrl);
            if (winner) return winner;
          }
        }
        throw new ApiError(503, 'CODE_ALLOCATION_FAILED', 'Unable to allocate short code');
      });
    },
    async getUrl(short_url) {
      return database('lookup', async () => {
        const record = (await model.findOne({ short_url }, PROJECTION).lean()) as UrlRecord | null;
        if (!record) throw new ApiError(404, 'URL_NOT_FOUND', 'URL not found');
        return record;
      });
    },
    async deleteShortUrl(short_url) {
      return database('delete', async () => {
        const record = (await model
          .findOneAndDelete({ short_url }, { projection: PROJECTION })
          .lean()) as UrlRecord | null;
        if (!record) throw new ApiError(404, 'URL_NOT_FOUND', 'URL not found');
        return record;
      });
    },
    async getUrlList({ limit, after }) {
      return database('list', async () => {
        const records = (await model
          .find(after ? { _id: { $gt: after } } : {}, PROJECTION)
          .sort({ _id: 1 })
          .limit(limit + 1)
          .lean()) as UrlRecord[];
        const more = records.length > limit;
        const data = records.slice(0, limit);
        return {
          error: false,
          message: 'URLs found',
          data,
          pagination: { limit, next: more ? String(data[data.length - 1]._id) : null },
        };
      });
    },
  };
}
