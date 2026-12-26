import type { Request, Response } from 'express';
import type { BlogService } from '../services/BlogService.ts';
import { blogId, blogSlug, blogQuery, blogAdminQuery } from '../utils/blog.ts';

export default function createBlogController(service: BlogService) {
  const cache = (res: Response) => res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=60');
  return {
    index: async (req: Request, res: Response) => {
      const result = await service.list(blogQuery(req.query));
      cache(res);
      res.json(result);
    },
    get: async (req: Request, res: Response) => {
      const result = await service.get(blogSlug(req.params.slug));
      cache(res);
      res.json(result);
    },
    adminIndex: async (req: Request, res: Response) => {
      res.json(await service.listAdmin(blogAdminQuery(req.query)));
    },
    adminGet: async (req: Request, res: Response) => {
      res.json(await service.getAdmin(blogId(req.params.id)));
    },
    create: async (req: Request, res: Response) => {
      res.status(201).json(await service.create(req.body));
    },
    update: async (req: Request, res: Response) => {
      res.json(await service.update(blogId(req.params.id), req.body));
    },
    delete: async (req: Request, res: Response) => {
      res.json(await service.delete(blogId(req.params.id)));
    },
  };
}
