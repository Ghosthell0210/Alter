import type { NextFunction, Request, Response } from 'express';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { isSqlConfigured } from '../db/index.ts';
import { claimOrVerifyPrimaryOwner } from '../db/repository.ts';
import { getOrCreateUser } from '../db/users.ts';
import { adminAuth } from '../lib/firebase-admin.ts';

export interface AuthRequest extends Request {
  user?: DecodedIdToken;
  dbUserId?: number;
}

class ForbiddenOwnerError extends Error {
  constructor() {
    super('Acceso denegado: este panel pertenece a otra cuenta de Google.');
  }
}

async function verifyAndRegisterToken(token: string, req: AuthRequest): Promise<void> {
  const decodedToken = await adminAuth.verifyIdToken(token);
  req.user = decodedToken;

  if (isSqlConfigured()) {
    const dbUser = await getOrCreateUser(decodedToken.uid, decodedToken.email || '');
    if (dbUser?.id) {
      req.dbUserId = dbUser.id;
      const allowed = await claimOrVerifyPrimaryOwner(dbUser.id);
      if (!allowed) {
        throw new ForbiddenOwnerError();
      }
    }
  }
}

export const requireAuth = async (req: AuthRequest, res: Response, next: NextFunction) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ ok: false, error: 'Unauthorized: Missing token' });
    return;
  }

  const token = authHeader.split('Bearer ')[1];
  try {
    await verifyAndRegisterToken(token, req);
    next();
  } catch (error) {
    if (error instanceof ForbiddenOwnerError) {
      res.status(403).json({ ok: false, error: error.message });
      return;
    }
    console.error('Error verifying Firebase ID token:', error);
    res.status(401).json({ ok: false, error: 'Unauthorized: Invalid token' });
  }
};

export const requireSseAuth = async (req: AuthRequest, res: Response, next: NextFunction) => {
  const authHeader = req.headers.authorization;
  const queryToken = typeof req.query.token === 'string' ? req.query.token : '';
  const token =
    authHeader && authHeader.startsWith('Bearer ')
      ? authHeader.split('Bearer ')[1]
      : queryToken;

  if (!token) {
    res.status(401).json({ ok: false, error: 'Unauthorized: Missing token' });
    return;
  }

  try {
    await verifyAndRegisterToken(token, req);
    next();
  } catch (error) {
    if (error instanceof ForbiddenOwnerError) {
      res.status(403).json({ ok: false, error: error.message });
      return;
    }
    console.error('Error verifying SSE Firebase ID token:', error);
    res.status(401).json({ ok: false, error: 'Unauthorized: Invalid token' });
  }
};
