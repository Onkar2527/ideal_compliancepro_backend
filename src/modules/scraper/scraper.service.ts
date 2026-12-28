import { BadRequestException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { DatabaseService } from '../../core/database/database.service';
import { CircularsService } from '../circulars/circulars.service';
import * as cheerio from 'cheerio';
import axios from 'axios';
import puppeteer from 'puppeteer';
import * as fs from 'fs';
import * as path from 'path';

@Injectable()
export class ScraperService implements OnModuleInit {
  private readonly logger = new Logger(ScraperService.name);
  private isRbiScraping = false;

  constructor(
    private readonly db: DatabaseService,
    private readonly circularsService: CircularsService,
  ) { }

  async onModuleInit() {
    const scraperFlag = String(process.env.ENABLE_SCRAPER).trim().toLowerCase();

    if (scraperFlag === 'false') {
      this.logger.log('Scraper is disabled (ENABLE_SCRAPER=false). This instance will only run as a background worker.');
      return;
    }
    this.logger.log('Starting continuous RBI & NABARD scraping service (Historical + Live)...');
    this.startContinuousScraping();
  }

  async runDryRun() {
    this.logger.log('Starting DRY RUN scrape (fetching 10 oldest circulars from default page)...');
    const rbiUrl = 'https://www.rbi.org.in/Scripts/BS_CircularIndexDisplay.aspx';
    const response = await axios.get(rbiUrl);
    await this.parseAndInsertCirculars(response.data, 10);
    this.logger.log('DRY RUN completed.');
  }

  private async startContinuousScraping() {
    let isInitialRun = true;
    while (true) {
      try {
        // Scrape NABARD circulars for current year
        await this.scrapeNabardCirculars();

        // Scrape RBI circulars
        if (isInitialRun) {
          await this.fetchHistoricalCirculars();
          isInitialRun = false;
        } else {
          const rbiUrl = 'https://www.rbi.org.in/Scripts/BS_CircularIndexDisplay.aspx';
          const response = await axios.get(rbiUrl);
          await this.parseAndInsertCirculars(response.data);
        }

        // Also check RBI Notifications page (catches Master Directions / items not yet on BS_CircularIndexDisplay)
        await this.scrapeRbiNotifications();
      } catch (err: any) {
        this.logger.error('Error in scraping loop', err.stack);
      }
      // Wait for 6 hours before scraping again
      await new Promise(resolve => setTimeout(resolve, 6 * 60 * 60 * 1000));
    }
  }

  async getRbiStatus() {
    const state = await this.db.findOne('SELECT * FROM scraper_state WHERE authority_name = $1', ['RBI']);
    return {
      running: this.isRbiScraping,
      last_processed_date: state?.last_processed_date || null,
      updated_at: state?.updated_at || null,
    };
  }

  private parseDateBound(input: string, isEnd: boolean): Date | null {
    const trimmed = String(input || '').trim();
    if (!trimmed) return null;

    // YYYY-MM-DD
    const ymd = trimmed.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (ymd) {
      const y = parseInt(ymd[1], 10);
      const m = parseInt(ymd[2], 10) - 1;
      const d = parseInt(ymd[3], 10);
      return new Date(Date.UTC(y, m, d, isEnd ? 23 : 0, isEnd ? 59 : 0, isEnd ? 59 : 0));
    }

    // MM-YYYY or MM/YYYY (e.g., 01-2017 to 12-2017)
    const my = trimmed.match(/^(\d{1,2})[-\/](\d{4})$/);
    if (my) {
      const m = parseInt(my[1], 10) - 1;
      const y = parseInt(my[2], 10);
      if (m < 0 || m > 11) return null;
      const d = isEnd ? new Date(Date.UTC(y, m + 1, 0)).getUTCDate() : 1;
      return new Date(Date.UTC(y, m, d, isEnd ? 23 : 0, isEnd ? 59 : 0, isEnd ? 59 : 0));
    }

    // YYYY
    const yr = trimmed.match(/^(\d{4})$/);
    if (yr) {
      const y = parseInt(yr[1], 10);
      return isEnd
        ? new Date(Date.UTC(y, 11, 31, 23, 59, 59))
        : new Date(Date.UTC(y, 0, 1, 0, 0, 0));
    }

    return null;
  }

  async triggerRbiScrapeRange(startDateInput?: string, endDateInput?: string) {
    if (this.isRbiScraping) {
      return {
        started: false,
        message: 'RBI scraper is already running. Check GET /scraper/rbi/status.',
      };
    }

    const startDate = startDateInput
      ? this.parseDateBound(startDateInput, false)
      : new Date(Date.UTC(2017, 0, 1, 0, 0, 0));
    const endDate = endDateInput
      ? this.parseDateBound(endDateInput, true)
      : new Date();

    if (!startDate || isNaN(startDate.getTime())) {
      throw new BadRequestException('Invalid start_date. Use YYYY-MM-DD (e.g. 2017-01-01) or MM-YYYY (e.g. 01-2017).');
    }
    if (!endDate || isNaN(endDate.getTime())) {
      throw new BadRequestException('Invalid end_date. Use YYYY-MM-DD (e.g. 2017-12-31) or MM-YYYY (e.g. 12-2017).');
    }
    if (startDate > endDate) {
      throw new BadRequestException('start_date must be before or equal to end_date.');
    }

    const startIso = startDate.toISOString().split('T')[0];
    const endIso = endDate.toISOString().split('T')[0];

    this.logger.log(`[Manual Trigger] Starting RBI scrape for ${startIso} to ${endIso}...`);
    this.fetchHistoricalCirculars({ startDate, endDate }).catch(err => {
      this.logger.error(`[Manual Trigger] RBI scrape failed: ${err.message}`, err.stack);
    });

    return {
      started: true,
      start_date: startIso,
      end_date: endIso,
      message: `RBI scraping started in background for ${startIso} to ${endIso}. Tasks and amendments will be queued automatically.`,
    };
  }

  private getBrowserExecutablePath(): string | undefined {
    const candidatePaths = [
      process.env.PUPPETEER_EXECUTABLE_PATH,
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    ].filter((p): p is string => !!p && fs.existsSync(p));
    return candidatePaths[0];
  }

  private async fetchHistoricalCirculars(range?: { startDate: Date; endDate: Date }) {
    if (this.isRbiScraping) {
      this.logger.warn('RBI historical scraping is already in progress, skipping duplicate run.');
      return;
    }
    this.isRbiScraping = true;
    this.logger.log('Starting historical scraping using Puppeteer...');
    const puppeteerModule = await import('puppeteer');
    const puppeteer = puppeteerModule.default || puppeteerModule;
    const executablePath = this.getBrowserExecutablePath();
    if (executablePath) {
      this.logger.log(`Using browser executable: ${executablePath}`);
    }

    const browser = await puppeteer.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });
    try {
      const page = await browser.newPage();
      await page.goto('https://www.rbi.org.in/Scripts/BS_CircularIndexDisplay.aspx', { waitUntil: 'networkidle2' });

      const years = await page.evaluate(() => {
        const yearsList: string[] = [];
        const anchors = document.querySelectorAll('h2.year a');
        for (const a of Array.from(anchors)) {
          const text = (a as HTMLElement).innerText.trim();
          if (text === 'Archives') break;
          if (text.match(/^\d{4}$/)) yearsList.push(text);
        }
        return yearsList;
      });

      this.logger.log(`Found active years to scrape: ${years.join(', ')}`);
      years.sort((a, b) => parseInt(a) - parseInt(b));

      let startYear = 2017;
      let endYear = new Date().getUTCFullYear();

      if (range) {
        startYear = range.startDate.getUTCFullYear();
        endYear = range.endDate.getUTCFullYear();
        this.logger.log(`Scraping custom date range: ${range.startDate.toISOString().split('T')[0]} to ${range.endDate.toISOString().split('T')[0]}`);
      } else {
        const state = await this.db.findOne('SELECT * FROM scraper_state WHERE authority_name = $1', ['RBI']);
        const lastProcessedDate = state?.last_processed_date ? new Date(state.last_processed_date) : null;
        if (lastProcessedDate) {
          startYear = Math.max(2017, lastProcessedDate.getFullYear());
          this.logger.log(`Found last_processed_date: ${lastProcessedDate.toISOString()}. Resuming from year ${startYear}.`);
        } else {
          this.logger.log('No last_processed_date for RBI. Starting historical scrape from year 2017.');
        }
      }

      const yearsToScrape = years.filter(y => {
        const yr = parseInt(y, 10);
        return yr >= startYear && yr <= endYear;
      });

      for (const year of yearsToScrape) {
        this.logger.log(`Scraping year: ${year}...`);

        await page.evaluate((y) => {
          // First click the year to open the accordion
          const yearBtn = document.getElementById(`btn${y}`);
          if (yearBtn) yearBtn.click();
        }, year);

        await new Promise(r => setTimeout(r, 1000));

        await page.evaluate((y) => {
          // Then click 'All Months'
          const btn = document.getElementById(`${y}0`);
          if (btn) btn.click();
        }, year);

        try {
          // Wait until the table updates (we can check if the first circular year is the requested year)
          await new Promise(r => setTimeout(r, 8000)); // wait longer for AJAX
        } catch (e) {
          this.logger.warn(`Wait for nav timeout for year ${year}, proceeding anyway`);
        }

        const html = await page.content();
        await this.parseAndInsertCirculars(html, undefined, range);

        await new Promise(r => setTimeout(r, 5000));
      }
    } finally {
      await browser.close();
      this.isRbiScraping = false;
    }
  }

  private async parseAndInsertCirculars(html: string, limit?: number, range?: { startDate: Date; endDate: Date }) {
    const state = await this.db.findOne('SELECT * FROM scraper_state WHERE authority_name = $1', ['RBI']);
    const lastProcessedDate = state?.last_processed_date ? new Date(state.last_processed_date) : null;

    const $ = cheerio.load(html);
    const circulars: { date: string; title: string; reference_no?: string | null; link: string; isWithdrawn?: boolean }[] = [];

    $('table.tablebg tr').each((i, element) => {
      if (i === 0) return;
      const tds = $(element).find('td');
      if (tds.length >= 2) {
        const linkElement = $(tds[0]).find('a');
        const link = linkElement.attr('href') || '';
        const rawRefNo = $(tds[0]).text().replace(/\s+/g, ' ').trim();
        const dateText = $(tds[1]).text().trim();

        // Subject is in column 3 (index 3) on RBI table; fallback to column 2 if table has 3 columns
        let subject = '';
        if (tds.length >= 4) {
          subject = $(tds[3]).text().replace(/\s+/g, ' ').trim();
        } else if (tds.length === 3) {
          subject = $(tds[2]).text().replace(/\s+/g, ' ').trim();
        }

        // Use subject as the clean human-readable title, fallback to reference number
        const title = subject && subject.length > 3 ? subject : rawRefNo;
        const referenceNo = rawRefNo && rawRefNo !== title ? rawRefNo : null;

        const rowHtml = $(element).html() || '';
        const isWithdrawn = (rowHtml.toLowerCase().includes('withdrawn') && (rowHtml.toLowerCase().includes('red') || rowHtml.toLowerCase().includes('#ff0000'))) || title.toLowerCase().includes('[withdrawn]');

        if (dateText && title && link) {
          circulars.push({
            date: dateText,
            title,
            reference_no: referenceNo,
            link: link.startsWith('http') ? link : `https://www.rbi.org.in/Scripts/${link}`,
            isWithdrawn
          });
        }
      }
    });

    let circularsToProcess = circulars.reverse();
    if (limit) {
      circularsToProcess = circularsToProcess.slice(0, limit);
    }

    let newestDate: Date | null = null;

    for (const circular of circularsToProcess) {
      let dateStr = circular.date.trim();
      let circularDate: Date = new Date('invalid');

      // Match DD.MM.YYYY, DD/MM/YYYY, DD-MM-YYYY
      const dmyRegex = /^(\d{1,2})[.\-\/](\d{1,2})[.\-\/](\d{4})$/;
      const match = dateStr.match(dmyRegex);

      if (match) {
        const d = match[1].padStart(2, '0');
        const m = match[2].padStart(2, '0');
        const y = match[3];
        circularDate = new Date(`${y}-${m}-${d}T00:00:00Z`);
      } else {
        // Fallback for formats like "March 10 2021" or "10 March 2021"
        const tempDate = new Date(dateStr);
        if (!isNaN(tempDate.getTime())) {
          const y = tempDate.getFullYear();
          const m = (tempDate.getMonth() + 1).toString().padStart(2, '0');
          const d = tempDate.getDate().toString().padStart(2, '0');
          circularDate = new Date(`${y}-${m}-${d}T00:00:00Z`);
        }
      }

      if (isNaN(circularDate.getTime())) {
        this.logger.warn(`Could not parse date for circular: ${circular.title}`);
        continue;
      }

      if (range && (circularDate < range.startDate || circularDate > range.endDate)) {
        continue;
      }

      // if (lastProcessedDate && circularDate <= lastProcessedDate) {
      //   continue; 
      // }

      const exists = await this.db.findOne('SELECT id FROM circular WHERE title = $1', [circular.title]);
      if (exists) {
        continue;
      }

      this.logger.log(`Found new circular: ${circular.title}`);
      const authority = await this.db.findOne('SELECT id FROM authority WHERE name = $1 OR name LIKE $2', ['Reserve Bank of India (RBI)', '%RBI%']);
      if (!authority) {
        this.logger.error('RBI Authority not found in DB!');
        continue;
      }

      let pdfBuffer = null;
      let pdfName = 'circular.pdf';

      try {
        const browserHeaders = {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,application/pdf,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
          Referer: 'https://www.rbi.org.in/Scripts/BS_CircularIndexDisplay.aspx',
        };
        const detailPage = await axios.get(circular.link, { headers: browserHeaders, timeout: 30000 });
        const $detail = cheerio.load(detailPage.data);
        const pdfLink = $detail('a').filter((i, el) => $(el).attr('href')?.toLowerCase().endsWith('.pdf')).attr('href');

        if (pdfLink) {
          const actualPdfLink = pdfLink.startsWith('http') ? pdfLink : `https://www.rbi.org.in/Scripts/${pdfLink}`;
          const pdfResponse = await axios.get(actualPdfLink, {
            responseType: 'arraybuffer',
            timeout: 45000,
            headers: {
              ...browserHeaders,
              Accept: 'application/pdf,application/octet-stream,*/*;q=0.8',
              Referer: circular.link,
            },
          });
          const candidateBuf = Buffer.from(pdfResponse.data);
          const headerStr = candidateBuf.subarray(0, 1024).toString('latin1');
          if (!headerStr.includes('%PDF-')) {
            this.logger.warn(
              `Skipped invalid/blocked PDF for "${circular.title}" (${candidateBuf.length} bytes, missing %PDF- header — likely RBI firewall page).`,
            );
            pdfBuffer = null;
          } else {
            pdfBuffer = candidateBuf;
            const urlParts = actualPdfLink.split('/');
            pdfName = urlParts[urlParts.length - 1];
          }
        }
      } catch (e: any) {
        this.logger.warn(`Failed to fetch PDF for ${circular.title}: ${e.message}`);
      }

      try {
        if (pdfBuffer) {
          await this.circularsService.createWithFiles({
            authority_id: authority.id,
            reference_no: circular.reference_no,
            title: circular.title,
            published_date: circularDate.toISOString().split('T')[0],
            description: 'Automated scrape from RBI website',
            portal_website: circular.link,
            is_withdrawn: circular.isWithdrawn,
          }, [
            {
              buffer: pdfBuffer,
              filename: pdfName,
              mimetype: 'application/pdf'
            }
          ]).catch(e => this.logger.error(`Failed to insert circular ${circular.title} with PDF: ${e.message}`));
        } else {
          await this.circularsService.create({
            authority_id: authority.id,
            reference_no: circular.reference_no,
            title: circular.title,
            published_date: circularDate.toISOString().split('T')[0],
            description: 'Automated scrape from RBI website (No PDF found)',
            portal_website: circular.link,
            is_withdrawn: circular.isWithdrawn,
          }).catch(e => this.logger.error(`Failed to insert circular ${circular.title}: ${e.message}`));
        }
        this.logger.log(`Successfully processed circular: ${circular.title}`);
      } catch (e: any) {
        this.logger.error(`Failed to insert circular ${circular.title} into DB`, e.stack);
        continue;
      }

      if (!newestDate || circularDate > newestDate) {
        newestDate = circularDate;
      }
    }

    if (newestDate && (!lastProcessedDate || newestDate > lastProcessedDate)) {
      await this.db.query(`
         INSERT INTO scraper_state (authority_name, last_processed_date) 
         VALUES ('RBI', $1) 
         ON CONFLICT (authority_name) 
         DO UPDATE SET last_processed_date = $1, updated_at = CURRENT_TIMESTAMP
       `, [newestDate.toISOString().split('T')[0]]);
    }
  }

  async scrapeRbiNotifications(): Promise<{ added: number; skipped: number }> {
    this.logger.log('Checking RBI Notifications page (NotificationUser.aspx) for missing circulars...');
    let added = 0;
    let skipped = 0;

    let authority = await this.db.findOne(
      `SELECT id FROM authority WHERE name ILIKE '%Reserve Bank%' OR name ILIKE '%RBI%' LIMIT 1`,
    );
    if (!authority) {
      this.logger.warn('RBI authority not found in database. Skipping NotificationUser.aspx scrape.');
      return { added, skipped };
    }

    const browserHeaders = {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
      Referer: 'https://www.rbi.org.in/',
    };

    try {
      const res = await axios.get('https://www.rbi.org.in/Scripts/NotificationUser.aspx', {
        headers: browserHeaders,
        timeout: 30000,
      });
      const $ = cheerio.load(res.data);

      let currentDateText = '';
      const items: { dateText: string; title: string; detailLink: string; pdfLink: string }[] = [];

      $('table.tablebg tr').each((_, tr) => {
        const $tr = $(tr);
        const hdr = $tr.find('td.tableheader');
        if (hdr.length) {
          currentDateText = hdr.text().replace(/\s+/g, ' ').trim();
          return;
        }
        const titleEl = $tr.find('a.link2').first();
        if (!titleEl.length || !currentDateText) return;

        const title = titleEl.text().replace(/\s+/g, ' ').trim();
        const detailHref = titleEl.attr('href') || '';
        const pdfEl = $tr.find('a[href$=".PDF"], a[href$=".pdf"]').first();
        const pdfHref = pdfEl.attr('href') || '';

        if (!title || !pdfHref) return;
        items.push({
          dateText: currentDateText,
          title,
          detailLink: detailHref.startsWith('http')
            ? detailHref
            : `https://www.rbi.org.in/Scripts/${detailHref.replace(/^\/+/, '')}`,
          pdfLink: pdfHref.startsWith('http')
            ? pdfHref
            : `https://www.rbi.org.in/Scripts/${pdfHref.replace(/^\/+/, '')}`,
        });
      });

      const normalizeTitle = (t: string) =>
        String(t || '')
          .toLowerCase()
          .replace(/[–—-]/g, ' ')
          .replace(/[^a-z0-9\s]/g, '')
          .replace(/\s+/g, ' ')
          .trim();

      // Load existing RBI titles, portal links, and PDF filenames for strict zero-duplicate check
      const existingRes = await this.db.query(
        `SELECT title, portal_website, pdf_url FROM circular WHERE authority_id = $1`,
        [authority.id],
      );
      const existingTitles = new Set<string>();
      const existingUrls = new Set<string>();
      const existingPdfKeys = new Set<string>();
      for (const r of existingRes.rows) {
        if (r.title) existingTitles.add(normalizeTitle(r.title));
        if (r.portal_website) existingUrls.add(String(r.portal_website).trim().toLowerCase());
        if (r.pdf_url) {
          const fname = String(r.pdf_url).split('/').pop() || '';
          const baseKey = fname.replace(/_[a-f0-9]{16}(\.pdf)$/i, '$1').toLowerCase();
          if (baseKey) existingPdfKeys.add(baseKey);
        }
      }

      let newestDate: Date | null = null;

      // Process oldest-first so DB IDs stay chronological
      for (const item of items.reverse()) {
        const parsedDate = new Date(item.dateText);
        if (isNaN(parsedDate.getTime())) continue;
        const isoDate = `${parsedDate.getFullYear()}-${String(parsedDate.getMonth() + 1).padStart(2, '0')}-${String(parsedDate.getDate()).padStart(2, '0')}`;

        // Only inspect recent items (last 60 days) to avoid backfilling archived notifications unexpectedly
        const cutoff = new Date();
        cutoff.setDate(cutoff.getDate() - 60);
        if (parsedDate < cutoff) continue;

        const normTitle = normalizeTitle(item.title);
        const normDetailUrl = item.detailLink.trim().toLowerCase();
        const remotePdfName = (item.pdfLink.split('/').pop() || '').toLowerCase();

        // Strict duplicate guard across title, source URL, and original PDF filename
        if (
          existingTitles.has(normTitle) ||
          existingUrls.has(normDetailUrl) ||
          (remotePdfName && existingPdfKeys.has(remotePdfName))
        ) {
          skipped++;
          continue;
        }

        // Download PDF with full browser headers & verify %PDF- signature
        try {
          const pdfRes = await axios.get(item.pdfLink, {
            responseType: 'arraybuffer',
            timeout: 45000,
            headers: {
              ...browserHeaders,
              Accept: 'application/pdf,application/octet-stream,*/*;q=0.8',
              Referer: item.detailLink,
            },
          });
          const pdfBuffer = Buffer.from(pdfRes.data);
          if (!pdfBuffer.subarray(0, 1024).toString('latin1').includes('%PDF-')) {
            this.logger.warn(
              `[NotificationUser] Skipped blocked/invalid PDF for "${item.title}" (${pdfBuffer.length} bytes).`,
            );
            continue;
          }

          await this.circularsService.createWithFiles(
            {
              authority_id: authority.id,
              reference_no: null,
              title: item.title,
              published_date: isoDate,
              description: 'Automated scrape from RBI Notifications page',
              portal_website: item.detailLink,
              is_withdrawn: false,
            },
            [
              {
                buffer: pdfBuffer,
                filename: item.pdfLink.split('/').pop() || 'notification.pdf',
                mimetype: 'application/pdf',
              },
            ],
          );

          existingTitles.add(normTitle);
          existingUrls.add(normDetailUrl);
          if (remotePdfName) existingPdfKeys.add(remotePdfName);
          if (!newestDate || parsedDate > newestDate) {
            newestDate = parsedDate;
          }
          added++;
          this.logger.log(`[NotificationUser] Added new RBI notification (${isoDate}): ${item.title}`);
        } catch (err: any) {
          this.logger.warn(`[NotificationUser] Failed for "${item.title}": ${err?.message}`);
        }
      }

      if (newestDate) {
        const stateRow = await this.db.findOne(
          `SELECT last_processed_date FROM scraper_state WHERE authority_name = $1`,
          ['RBI'],
        );
        const currentLast = stateRow?.last_processed_date ? new Date(stateRow.last_processed_date) : null;
        if (!currentLast || newestDate > currentLast) {
          const newestIso = `${newestDate.getFullYear()}-${String(newestDate.getMonth() + 1).padStart(2, '0')}-${String(newestDate.getDate()).padStart(2, '0')}`;
          await this.db.query(
            `INSERT INTO scraper_state (authority_name, last_processed_date)
             VALUES ('RBI', $1)
             ON CONFLICT (authority_name)
             DO UPDATE SET last_processed_date = $1, updated_at = CURRENT_TIMESTAMP`,
            [newestIso],
          );
          this.logger.log(`[NotificationUser] Updated scraper_state for RBI to ${newestIso}.`);
        }
      }

      this.logger.log(`[NotificationUser] Complete — added: ${added}, skipped duplicates: ${skipped}.`);
    } catch (err: any) {
      this.logger.error(`[NotificationUser] Scrape failed: ${err?.message}`);
    }

    return { added, skipped };
  }

  async scrapeNabardCirculars(targetYear?: number) {
    let startYear = targetYear || 2024;
    const endYear = targetYear || new Date().getFullYear();

    if (!targetYear) {
      const state = await this.db.findOne('SELECT * FROM scraper_state WHERE authority_name = $1', ['NABARD']);
      const lastProcessedDate = state?.last_processed_date ? new Date(state.last_processed_date) : null;
      if (lastProcessedDate) {
        startYear = Math.max(2024, lastProcessedDate.getFullYear());
      }
    }

    const nabardUrl = 'https://www.nabard.org/circulars.aspx?cid=504&id=24';
    this.logger.log(`[NABARD] Scraping circulars for years ${startYear} to ${endYear} from ${nabardUrl}...`);

    const backendRoot = process.cwd();
    const nabardDir = path.join(backendRoot, 'nabard_circular');
    const uploadsNabardDir = path.join(backendRoot, 'uploads', 'nabard_circular');
    if (!fs.existsSync(nabardDir)) fs.mkdirSync(nabardDir, { recursive: true });
    if (!fs.existsSync(uploadsNabardDir)) fs.mkdirSync(uploadsNabardDir, { recursive: true });

    let authority = await this.db.findOne("SELECT id FROM authority WHERE name ILIKE '%NABARD%' LIMIT 1");
    if (!authority) {
      const authRes = await this.db.query("INSERT INTO authority (name, source_url) VALUES ($1, $2) RETURNING id", [
        'National Bank for Agriculture and Rural Development (NABARD)',
        'https://www.nabard.org/'
      ]);
      authority = authRes.rows[0];
    }

    const monthMap: Record<string, string> = {
      january: '01', february: '02', march: '03', april: '04',
      may: '05', june: '06', july: '07', august: '08',
      september: '09', october: '10', november: '11', december: '12',
      jan: '01', feb: '02', mar: '03', apr: '04', jun: '06', jul: '07',
      aug: '08', sep: '09', sept: '09', oct: '10', nov: '11', dec: '12'
    };

    const puppeteerModule = await import('puppeteer');
    const puppeteerLib = puppeteerModule.default || puppeteerModule;
    const executablePath = this.getBrowserExecutablePath();
    const browser = await puppeteerLib.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });

    try {
      const page = await browser.newPage();
      await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');
      await page.goto(nabardUrl, { waitUntil: 'networkidle2', timeout: 60000 });

      let newestDate: Date | null = null;

      for (let yr = startYear; yr <= endYear; yr++) {
        this.logger.log(`[NABARD] Selecting year ${yr}...`);
        const clicked = await page.evaluate((targetYr) => {
          const links = Array.from(document.querySelectorAll('a[id*="lbYear"], a[href*="lbYear"]'));
          const match = links.find(a => (a as HTMLElement).innerText.trim() === String(targetYr));
          if (match) {
            (match as HTMLElement).click();
            return true;
          }
          return false;
        }, yr);

        if (clicked) {
          await page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 30000 }).catch(() => {});
          await new Promise(r => setTimeout(r, 2000));
        }

        const html = await page.content();
        const $ = cheerio.load(html);
        const rows = $('.circulars_row').toArray().reverse();
        this.logger.log(`[NABARD] Year ${yr}: found ${rows.length} date groups.`);

        for (let i = 0; i < rows.length; i++) {
          const row = rows[i];
          const rawDate = $(row).find('.circulars_date, [id*="lblPDate"]').text().trim();
          const dateLine = rawDate.split('\n')[0].trim().replace(/\s+/g, ' ');

          let circularDate: Date | null = null;
          const dmyMatch = dateLine.match(/^(\d{1,2})[\s\-]+([a-zA-Z]+)[\s\-]+(\d{4})/);
          if (dmyMatch) {
            const d = dmyMatch[1].padStart(2, '0');
            const m = monthMap[dmyMatch[2].toLowerCase()];
            const y = dmyMatch[3];
            if (m) circularDate = new Date(`${y}-${m}-${d}T00:00:00Z`);
          } else {
            const numMatch = dateLine.match(/^(\d{1,2})[.\-\/](\d{1,2})[.\-\/](\d{4})/);
            if (numMatch) {
              const d = numMatch[1].padStart(2, '0');
              const m = numMatch[2].padStart(2, '0');
              const y = numMatch[3];
              circularDate = new Date(`${y}-${m}-${d}T00:00:00Z`);
            }
          }

          if (!circularDate || isNaN(circularDate.getTime())) continue;
          if (circularDate.getFullYear() !== yr) continue;

          const details = $(row).find('.circulars_details');
          for (let j = 0; j < details.length; j++) {
            const detail = details[j];
            const linkEl = $(detail).find('.circulars_name a.pdfLink').first();
            let title = linkEl.text().replace(/\s+/g, ' ').trim();
            if (!title) {
              title = $(detail).find('.circulars_name').text().replace(/\s+/g, ' ').trim();
            }
            if (title.length > 20 && title.slice(0, Math.floor(title.length / 2)).trim() === title.slice(Math.floor(title.length / 2)).trim()) {
              title = title.slice(0, Math.floor(title.length / 2)).trim();
            }

            const href = linkEl.attr('href') || $(detail).find('a[href*=".pdf"]').first().attr('href') || '';
            if (!href) continue;

            const fullPdfUrl = href.startsWith('http') ? href : `https://www.nabard.org${href.startsWith('/') ? '' : '/'}${href}`;
            const originalFileName = href.split('/').pop() || 'circular.pdf';

            const cirMatch = originalFileName.match(/cir[_\s-]*([0-9]+)/i);
            const referenceNo = cirMatch ? `NABARD Cir No. ${cirMatch[1]}` : null;
            const dbTitle = title.length > 490 ? title.substring(0, 487) + '...' : title;

            const exists = await this.db.findOne(
              `SELECT id FROM circular WHERE authority_id = $1 AND (title = $2 OR (reference_no IS NOT NULL AND reference_no = $3))`,
              [authority.id, dbTitle, referenceNo]
            );
            if (exists) continue;

            let pdfBuffer: Buffer | null = null;
            try {
              const pdfRes = await axios.get(fullPdfUrl, {
                responseType: 'arraybuffer',
                headers: {
                  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
                },
                timeout: 30000
              });
              pdfBuffer = Buffer.from(pdfRes.data);
            } catch (e: any) {
              this.logger.warn(`[NABARD] Failed to fetch PDF for ${title}: ${e.message}`);
            }

            const dateStr = circularDate.toISOString().split('T')[0];
            const yearStr = circularDate.getFullYear().toString();
            const monthStr = (circularDate.getMonth() + 1).toString().padStart(2, '0');
            const sanitize = (s: string) => s.replace(/[^a-zA-Z0-9_\-\.]/g, '_').replace(/_+/g, '_');
            const shortTitle = sanitize(title.substring(0, 60));
            const descriptiveName = `${dateStr}_${referenceNo ? sanitize(referenceNo) + '_' : ''}${shortTitle}.pdf`;

            const targetUploadsMonthDir = path.join(uploadsNabardDir, yearStr, monthStr);
            const targetRootMonthDir = path.join(nabardDir, yearStr, monthStr);
            if (!fs.existsSync(targetUploadsMonthDir)) fs.mkdirSync(targetUploadsMonthDir, { recursive: true });
            if (!fs.existsSync(targetRootMonthDir)) fs.mkdirSync(targetRootMonthDir, { recursive: true });

            if (pdfBuffer) {
              try {
                fs.writeFileSync(path.join(targetRootMonthDir, descriptiveName), pdfBuffer);
                fs.writeFileSync(path.join(targetUploadsMonthDir, descriptiveName), pdfBuffer);
              } catch (err: any) {
                this.logger.warn(`[NABARD] Error saving local copy to nabard_circular: ${err.message}`);
              }

              try {
                await this.circularsService.createWithFiles({
                  authority_id: authority.id,
                  reference_no: referenceNo || undefined,
                  title: dbTitle,
                  published_date: dateStr,
                  description: title,
                  portal_website: fullPdfUrl,
                  is_withdrawn: false,
                  is_applicable: true,
                  is_active: true,
                }, [
                  {
                    buffer: pdfBuffer,
                    filename: descriptiveName,
                    mimetype: 'application/pdf'
                  }
                ]);

                this.logger.log(`[NABARD] Successfully processed & queued circular: ${title}`);
              } catch (err: any) {
                this.logger.error(`[NABARD] Failed to insert circular ${title}: ${err.message}`);
              }
            }

            if (!newestDate || circularDate > newestDate) {
              newestDate = circularDate;
            }
          }
        }
      }

      if (newestDate) {
        await this.db.query(`
          INSERT INTO scraper_state (authority_name, last_processed_date)
          VALUES ('NABARD', $1)
          ON CONFLICT (authority_name)
          DO UPDATE SET last_processed_date = $1, updated_at = CURRENT_TIMESTAMP
        `, [newestDate.toISOString().split('T')[0]]);
      }
    } catch (err: any) {
      this.logger.error(`[NABARD] Error scraping NABARD circulars: ${err.message}`);
    } finally {
      await browser.close();
    }
  }
}
