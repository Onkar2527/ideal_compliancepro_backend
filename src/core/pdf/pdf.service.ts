import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as fs from 'fs';
import * as path from 'path';
import * as http from 'http';
import puppeteer from 'puppeteer';
import { createWorker } from 'tesseract.js';

@Injectable()
export class PdfService {
  private readonly logger = new Logger(PdfService.name);

  constructor(private configService: ConfigService) {}

  async extractText(buffer: Buffer): Promise<string> {
    try {
      if (!buffer || buffer.length < 5) {
        throw new Error('Empty or invalid PDF buffer.');
      }

      // Guard against HTML error pages saved with a .pdf extension
      const header = buffer.subarray(0, 1024).toString('latin1');
      if (!header.includes('%PDF-')) {
        const preview = buffer.subarray(0, 120).toString('utf8').replace(/\s+/g, ' ').trim();
        throw new Error(`Invalid PDF file (missing %PDF- header). Content starts with: ${preview}`);
      }

      this.logger.debug(`Extracting text using unpdf (pdfjs-dist)`);
      const unpdf = await import('unpdf');
      // Pass an independent copy so pdfjs-dist/unpdf cannot detach `buffer` before OCR fallback
      const uint8Array = new Uint8Array(buffer);
      const data = await unpdf.extractText(uint8Array);
      const textOutput = Array.isArray(data.text) ? data.text.join('\n') : String(data.text || '');
      const realCharCount = textOutput.replace(/[^a-zA-Z0-9\u0900-\u097F]/g, '').length;

      this.logger.log(
        `unpdf extracted raw=${textOutput.length} chars, readable(eng+mar)=${realCharCount} chars.`,
      );

      if (realCharCount >= 100) {
        return textOutput;
      }

      // Fallback: real local image OCR (Puppeteer + pdfjs-dist -> PNG -> Tesseract eng+mar)
      this.logger.warn(
        `Scanned/low-text PDF detected (${realCharCount} readable chars) — running local Tesseract OCR (eng+mar)...`,
      );
      const ocrText = await this.extractTextWithLocalOcr(buffer);
      const ocrReadable = ocrText.replace(/[^a-zA-Z0-9\u0900-\u097F]/g, '').length;

      if (ocrReadable >= 100) {
        this.logger.log(
          `Local OCR successfully extracted ${ocrText.length} chars (${ocrReadable} readable eng+mar).`,
        );
        return ocrText;
      }

      throw new Error(
        `PDF contains only ${realCharCount} readable char(s) and local OCR extracted ${ocrReadable} char(s). Cannot generate tasks.`,
      );
    } catch (error) {
      this.logger.error('Failed to extract text from PDF', error);
      throw error;
    }
  }

  private async renderPdfPagesToPng(buffer: Buffer, maxPages: number): Promise<Buffer[]> {
    const pdfjsDir = path.join(process.cwd(), 'node_modules', 'pdfjs-dist', 'build');
    const pdfMjs = path.join(pdfjsDir, 'pdf.min.mjs');
    const workerMjs = path.join(pdfjsDir, 'pdf.worker.min.mjs');

    if (!fs.existsSync(pdfMjs) || !fs.existsSync(workerMjs)) {
      throw new Error(`pdfjs-dist build files not found in ${pdfjsDir}`);
    }

    const html = `<!doctype html>
      <html>
        <body>
          <script type="module">
            import * as pdfjsLib from '/pdf.min.mjs';
            pdfjsLib.GlobalWorkerOptions.workerSrc = '/pdf.worker.min.mjs';

            window.__renderPages = async (maxPages, scale) => {
              const res = await fetch('/doc.pdf');
              const arrBuf = await res.arrayBuffer();
              const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(arrBuf) }).promise;
              const total = Math.min(pdf.numPages, maxPages);
              const images = [];
              for (let p = 1; p <= total; p++) {
                const page = await pdf.getPage(p);
                const viewport = page.getViewport({ scale });
                const canvas = document.createElement('canvas');
                canvas.width = viewport.width;
                canvas.height = viewport.height;
                const ctx = canvas.getContext('2d');
                ctx.fillStyle = '#ffffff';
                ctx.fillRect(0, 0, canvas.width, canvas.height);
                await page.render({ canvasContext: ctx, viewport }).promise;
                images.push(canvas.toDataURL('image/png'));
              }
              return { numPages: pdf.numPages, images };
            };
            window.__pdfReady = true;
          </script>
        </body>
      </html>`;

    const server = http.createServer((req, res) => {
      if (req.url === '/pdf.min.mjs') {
        res.writeHead(200, { 'Content-Type': 'application/javascript' });
        fs.createReadStream(pdfMjs).pipe(res);
      } else if (req.url === '/pdf.worker.min.mjs') {
        res.writeHead(200, { 'Content-Type': 'application/javascript' });
        fs.createReadStream(workerMjs).pipe(res);
      } else if (req.url === '/doc.pdf') {
        res.writeHead(200, { 'Content-Type': 'application/pdf' });
        res.end(buffer);
      } else {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(html);
      }
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address() as any;
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const candidateExecutables = [
      process.env.CHROME_EXECUTABLE_PATH,
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    ].filter((p): p is string => Boolean(p && fs.existsSync(p)));

    let browser: any = null;
    try {
      browser = await puppeteer.launch({
        headless: true,
        ...(candidateExecutables.length > 0 ? { executablePath: candidateExecutables[0] } : {}),
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
      });
      const page = await browser.newPage();
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForFunction('window.__pdfReady === true', { timeout: 15000 });

      const result: { numPages: number; images: string[] } = await page.evaluate(
        (mp: number, sc: number) => (window as any).__renderPages(mp, sc),
        maxPages,
        2.0,
      );

      this.logger.log(
        `Rendered ${result.images.length}/${result.numPages} PDF page(s) to PNG for Tesseract OCR.`,
      );

      return result.images.map((dataUrl) => {
        const base64 = dataUrl.replace(/^data:image\/png;base64,/, '');
        return Buffer.from(base64, 'base64');
      });
    } finally {
      if (browser) await browser.close().catch(() => {});
      server.close();
    }
  }

  private async extractTextWithLocalOcr(buffer: Buffer): Promise<string> {
    const maxPages = Math.max(
      1,
      parseInt(process.env.OCR_MAX_PAGES || this.configService.get<string>('OCR_MAX_PAGES', '8'), 10),
    );
    const langsRaw =
      process.env.OCR_LANGS || this.configService.get<string>('OCR_LANGS', 'eng+mar');
    const langs = langsRaw.split('+').map((s) => s.trim()).filter(Boolean);

    const pagePngs = await this.renderPdfPagesToPng(buffer, maxPages);
    if (pagePngs.length === 0) return '';

    const worker = await createWorker(langs.length > 1 ? langs : langs[0] || 'eng');
    try {
      const pageTexts: string[] = [];
      for (let i = 0; i < pagePngs.length; i++) {
        this.logger.debug(`OCR processing page ${i + 1}/${pagePngs.length} (${langs.join('+')})...`);
        const {
          data: { text },
        } = await worker.recognize(pagePngs[i]);
        if (text && text.trim()) {
          pageTexts.push(text.trim());
        }
      }
      return pageTexts.join('\n\n');
    } finally {
      await worker.terminate().catch(() => {});
    }
  }
}
