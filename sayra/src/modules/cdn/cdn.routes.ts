import { Router } from 'express';
import { asyncHandler } from '../../common/middleware/asyncHandler';
import { publicApiRateLimiter } from '../../common/middleware/rateLimit';
import { CdnController } from './cdn.controller';

const cdnRouter = Router();

cdnRouter.get('/config', publicApiRateLimiter, asyncHandler(CdnController.getConfig));

export default cdnRouter;
export { cdnRouter };
