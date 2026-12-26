import fs from 'node:fs';
import path from 'node:path';
import type { Request, Response } from 'express';
import markdownit from 'markdown-it';
import { ROOT } from '../../../config.ts';
import { routes } from '../routes/docs.ts';

const md = markdownit();
let renderedReadme: string | undefined;

/** Repository-owned documentation is cached per process; restart/watch to refresh. */
const MainController = {
  index: (_req: Request, res: Response) => {
    res.json(routes);
  },
  render: (_req: Request, res: Response) => {
    if (renderedReadme === undefined) {
      renderedReadme = md.render(fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8'));
    }
    return res.render('index.ejs', { md: renderedReadme, routes });
  },
};

export default MainController;
