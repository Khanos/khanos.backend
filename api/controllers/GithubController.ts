import type { Request, Response } from 'express';
import type { GithubPagination, GithubService } from '../services/GithubService.ts';
import { positiveInteger } from '../utils/index.ts';

function pagination(req: Request): GithubPagination {
  return {
    page: positiveInteger(req.query.page, 1, 1000),
    perPage: positiveInteger(req.query.per_page, 30, 100),
  };
}

/** GitHub payloads retain their existing search-object / commit-array success shapes. */
export default function createGithubController(service: GithubService) {
  return {
    /** GET /api/github/getCommits/:word: public commit-message phrase search. */
    getCommits: async (req: Request, res: Response) => {
      res.json(await service.getCommitsByWord(req.params.word, pagination(req), req.dependencySignal));
    },
    /** GET /api/github/getCommitsByRepoAndOwner/:owner/:repo. */
    getCommitsByRepoAndOwner: async (req: Request, res: Response) => {
      res.json(
        await service.getCommitsByRepoAndOwner(
          req.params.repo,
          req.params.owner,
          pagination(req),
          req.dependencySignal,
        ),
      );
    },
  };
}
