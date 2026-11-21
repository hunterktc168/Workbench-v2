import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ path: string[] }> }
): Promise<NextResponse> {
  const { path: segments = [] } = await context.params;
  if (segments.length === 0) {
    return new NextResponse('Not Found', { status: 404 });
  }

  const rootDir = path.resolve(process.cwd(), 'js');
  const targetPath = path.resolve(rootDir, ...segments);

  if (!targetPath.startsWith(rootDir + path.sep) || !targetPath.endsWith('.js')) {
    return new NextResponse('Not Found', { status: 404 });
  }

  try {
    const code = await readFile(targetPath, 'utf8');
    return new NextResponse(code, {
      status: 200,
      headers: {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
      },
    });
  } catch {
    return new NextResponse('Not Found', { status: 404 });
  }
}
