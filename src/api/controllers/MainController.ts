import type { Request, Response } from 'express';
import pkg from '../../../package.json' with { type: 'json' };
import { routes } from '../routes/docs.ts';

/** JSON-only API metadata and endpoint catalog. */
const MainController = {
  root: (_req: Request, res: Response) => {
    res.json({
      service: pkg.name,
      version: pkg.version,
      endpoints: routes,
    });
  },
  index: (_req: Request, res: Response) => {
    res.json(routes);
  },
};

export default MainController;
