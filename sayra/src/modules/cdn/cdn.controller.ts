import { Request, Response } from 'express';
import { CdnStation } from './cdn.station';

export const CdnController = {
  async getConfig(req: Request, res: Response) {
    const result = await CdnStation.selectCdnForRequest(req);

    // CDN selection is client-IP-specific and must never be cached by shared CDNs/proxies
    res.setHeader('Cache-Control', 'private, no-store, no-cache, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Vary', 'Origin');

    return res.ok(result);
  },
};
