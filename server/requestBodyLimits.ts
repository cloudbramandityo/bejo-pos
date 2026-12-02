import express, { type Express, type Request, type Response, type NextFunction } from 'express';
import { MARKETING_SERVER_MAX_IMAGE_BYTES, MARKETING_SERVER_MAX_VIDEO_BYTES } from '../src/utils/marketingMedia';
import { FIXED_ASSET_REQUEST_MAX_BYTES } from '../src/utils/fixedAssets';

export function requestBodyLimit(pathname: string): number {
  if (pathname === '/api/marketing/tiktok-infeed-ads/publish' ||
      pathname === '/api/marketing/whatsapp-status-ads/publish') {
    return 4 * Math.ceil(MARKETING_SERVER_MAX_VIDEO_BYTES / 3) + 64 * 1024;
  }
  if (pathname === '/api/marketing/shopee-discovery-ads/publish') {
    return 4 * Math.ceil(MARKETING_SERVER_MAX_IMAGE_BYTES / 3) + 64 * 1024;
  }
  if (pathname === '/api/fixed-assets' || pathname === '/api/fixed-assets/restore') {
    return FIXED_ASSET_REQUEST_MAX_BYTES;
  }
  if (pathname === '/api/journal/sheets') return 5 * 1024 * 1024;
  if (pathname === '/api/invoices' || pathname.startsWith('/api/invoices/') ||
      pathname === '/api/users' || pathname === '/api/users/me' ||
      pathname.startsWith('/api/marketing/')) return 1024 * 1024;
  if (pathname === '/api/generate-image' || pathname === '/api/generate-video' ||
      pathname === '/api/ai-assistant') return 5 * 1024 * 1024;
  return 64 * 1024;
}

export function registerRequestBodyLimits(app: Express): void {
  const parsers = new Map<number, ReturnType<typeof express.json>>();
  app.use((req, res, next) => {
    const limit = requestBodyLimit(req.path);
    let parser = parsers.get(limit);
    if (!parser) {
      parser = express.json({ limit });
      parsers.set(limit, parser);
    }
    parser(req, res, next);
  });
  app.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (typeof error !== 'object' || error === null || !('type' in error)) {
      next(error);
      return;
    }
    if (error.type === 'entity.too.large') {
      res.status(413).json({ success: false, code: 'PAYLOAD_TOO_LARGE', error: 'Data terlalu besar untuk permintaan ini.' });
    } else if (error.type === 'entity.parse.failed') {
      res.status(400).json({ success: false, code: 'INVALID_JSON', error: 'Format data yang dikirim tidak sah.' });
    } else {
      next(error);
    }
  });
}
