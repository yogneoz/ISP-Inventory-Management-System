import type { Request, Response } from 'express';
import { pgPool } from '../app';
import { buildTscRegister } from '../services/tscRegister.service';

/** GET /api/accounting/tsc-register — read-only; posts and files nothing. */
export async function get_tscRegister(req: Request, res: Response): Promise<any> {
  const payload = await buildTscRegister(pgPool, {
    fromAD: typeof req.query.fromAD === 'string' ? req.query.fromAD : null,
    toAD: typeof req.query.toAD === 'string' ? req.query.toAD : null,
    branchId: typeof req.query.branchId === 'string' ? req.query.branchId : null,
    bsMonth: typeof req.query.bsMonth === 'string' ? req.query.bsMonth : null,
  });
  return res.json(payload);
}
