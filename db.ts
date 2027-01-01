import mongoose from 'mongoose';
import type { AppConfig } from './config.ts';
import BlogPostModel from './src/api/models/BlogPostModel.ts';
import UrlModel from './src/api/models/UrlModel.ts';

export interface MongoIndexInfo {
  name?: string;
  key: Record<string, unknown>;
  unique?: boolean;
  sparse?: boolean;
  partialFilterExpression?: unknown;
  collation?: { locale?: string };
}

export interface IndexCollection {
  indexes(): Promise<MongoIndexInfo[]>;
}

interface CodedError extends Error {
  code?: string;
}

export function isRequiredUrlIndex(index: MongoIndexInfo, field: string): boolean {
  return (
    index.unique === true &&
    !index.sparse &&
    !index.partialFilterExpression &&
    (!index.collation || index.collation.locale === 'simple') &&
    Object.keys(index.key).length === 1 &&
    index.key[field] === 1
  );
}

export async function readUrlIndexes(collection: IndexCollection): Promise<MongoIndexInfo[]> {
  try {
    return await collection.indexes();
  } catch (error) {
    if ((error as { code?: unknown })?.code === 26) return []; // Missing collection; reading must not create it.
    throw error;
  }
}

export async function requireUrlIndexes(collection: IndexCollection): Promise<void> {
  const indexes = await readUrlIndexes(collection);
  for (const field of ['short_url', 'original_url']) {
    if (!indexes.some((index) => isRequiredUrlIndex(index, field))) {
      const error: CodedError = new Error(
        'Required URL uniqueness indexes are missing; run the documented preflight/migration',
      );
      error.code = 'URL_INDEXES_MISSING';
      throw error;
    }
  }
}

export async function requireBlogIndexes(collection: IndexCollection): Promise<void> {
  const indexes = await readUrlIndexes(collection);
  if (!indexes.some((index) => isRequiredUrlIndex(index, 'slug'))) {
    const error: CodedError = new Error('Required blog uniqueness index is missing; run blog import');
    error.code = 'BLOG_INDEXES_MISSING';
    throw error;
  }
}

export interface DatabaseLifecycle {
  connect(config: AppConfig): Promise<void>;
  disconnect(): Promise<void>;
  isReady(): boolean;
}

const mongoDB: DatabaseLifecycle = {
  async connect(config: AppConfig) {
    await mongoose.connect(config.connectionUrl!, {
      dbName: config.databaseName,
      autoIndex: false,
      autoCreate: false,
      serverSelectionTimeoutMS: 5000,
      maxPoolSize: config.mongoPoolSize,
      waitQueueTimeoutMS: 2000,
      socketTimeoutMS: 10000,
    });
    await requireUrlIndexes(UrlModel.collection);
    await requireBlogIndexes(BlogPostModel.collection);
  },
  async disconnect() {
    await mongoose.connection.close();
  },
  isReady() {
    return mongoose.connection.readyState === 1;
  },
};

export default mongoDB;
