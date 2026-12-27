import { Router } from 'express';
import cors from 'cors';
import type { BlogService } from '../services/BlogService.ts';
import type { GithubService } from '../services/GithubService.ts';
import type { UrlService } from '../services/UrlShortenerService.ts';
import MainController from '../controllers/MainController.ts';
import createGithubController from '../controllers/GithubController.ts';
import createUrlController from '../controllers/UrlShortenerController.ts';
import createBlogController from '../controllers/BlogController.ts';
import ownerAuth from '../middlewares/ownerAuth.ts';

export interface RouterDependencies {
  githubService: GithubService;
  urlService: UrlService;
  ownerToken: string;
  blogService: BlogService;
  githubAllowedOrigins: readonly string[];
}

/** Actual route composition; dependencies are plain services, with no import side effects. */
export default function createRouter({
  githubService,
  urlService,
  ownerToken,
  blogService,
  githubAllowedOrigins,
}: RouterDependencies): Router {
  const router = Router();
  const publicCors = cors({ methods: ['GET', 'HEAD'] });
  const githubCors = cors({ methods: ['GET', 'HEAD'], origin: [...githubAllowedOrigins] });
  const github = createGithubController(githubService);
  const urls = createUrlController(urlService);
  const blog = createBlogController(blogService);
  const authorize = ownerAuth(ownerToken);
  router.get('/', publicCors, MainController.index);
  router.get('/github/getCommits/:word', githubCors, github.getCommits);
  router.get('/github/getCommitsByRepoAndOwner/:owner/:repo', githubCors, github.getCommitsByRepoAndOwner);
  router.use('/url', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.vary('Authorization');
    next();
  });
  router.get('/url', authorize, urls.index);
  router.post('/url/create', authorize, urls.create);
  router.delete('/url/delete/:short_url', authorize, urls.delete);
  router.get('/url/:short_url', publicCors, urls.getUrl);
  router.use('/blog', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  router.get('/blog', publicCors, blog.index);
  router.get('/blog/admin', authorize, blog.adminIndex);
  router.get('/blog/admin/:id', authorize, blog.adminGet);
  router.get('/blog/:slug', publicCors, blog.get);
  router.post('/blog', authorize, blog.create);
  router.patch('/blog/:id', authorize, blog.update);
  router.delete('/blog/:id', authorize, blog.delete);
  return router;
}
