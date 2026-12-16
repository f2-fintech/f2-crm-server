export const DEFAULT_DRIVE_ROOT_FOLDER_ID =
  process.env.DRIVE_ROOT_FOLDER_ID || '1xFVOGEiQNshKBpA8tQoedy9FfPTP4rjn';

export const DEFAULT_MIS_SPREADSHEET_ID =
  process.env.MIS_SPREADSHEET_ID ||
  '15cVL3BK6yXPTwGGG0s_gp-jW-KxS-70cXn__6C8VCBs';

export interface SheetTabInfo {
  sheetId: number | string;
  name: string;
  rows: number;
  cols: number;
}

export interface SheetDataResult {
  headers: string[];
  rows: any[][];
}

export function isGoogleConfigured(): boolean {
  const url = (process.env.APPS_SCRIPT_URL || '').trim();
  const token = (process.env.APPS_SCRIPT_TOKEN || '').trim();
  return Boolean(url && token);
}

export async function callAppsScript<T = any>(
  action: string,
  payload: Record<string, any> = {},
): Promise<T> {
  const url = (process.env.APPS_SCRIPT_URL || '').trim();
  const token = (process.env.APPS_SCRIPT_TOKEN || '').trim();

  if (!url || !token) {
    throw new Error(
      'Google Apps Script not configured: set APPS_SCRIPT_URL and APPS_SCRIPT_TOKEN in .env',
    );
  }

  const requestBody = JSON.stringify({
    token,
    action,
    ...payload,
  });

  let attempt = 0;
  const maxAttempts = 3;
  let lastError: any = null;

  while (attempt < maxAttempts) {
    attempt++;
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: requestBody,
        redirect: 'follow',
        signal: AbortSignal.timeout(45000),
      });

      if (!response.ok) {
        if (
          [429, 500, 502, 503, 504].includes(response.status) &&
          attempt < maxAttempts
        ) {
          await new Promise((r) => setTimeout(r, Math.pow(2, attempt) * 500));
          continue;
        }
        const text = await response.text();
        throw new Error(
          `Apps Script responded with HTTP ${response.status}: ${text.slice(0, 200)}`,
        );
      }

      const text = await response.text();
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && (parsed.ok === false || parsed.error)) {
        throw new Error(parsed.error || parsed.message || 'Apps Script failure');
      }
      return parsed as T;
    } catch (err: any) {
      lastError = err;
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, Math.pow(2, attempt) * 500));
      }
    }
  }

  throw lastError || new Error(`Apps Script action "${action}" failed`);
}

export async function listTabs(spreadsheetId?: string): Promise<SheetTabInfo[]> {
  const targetId = spreadsheetId || DEFAULT_MIS_SPREADSHEET_ID;
  const res = await callAppsScript<any>('listTabs', { spreadsheetId: targetId });
  const list = Array.isArray(res)
    ? res
    : Array.isArray(res?.tabs)
      ? res.tabs
      : Array.isArray(res?.data)
        ? res.data
        : Array.isArray(res?.sheets)
          ? res.sheets
          : [];
  if (list.length) {
    return list.map((item: any, idx: number) => ({
      sheetId: item.sheetId ?? item.id ?? idx,
      name: item.name ?? item.title ?? `Sheet${idx + 1}`,
      rows: item.rows ?? item.rowCount ?? 0,
      cols: item.cols ?? item.colCount ?? item.columnCount ?? 0,
    }));
  }
  return [];
}

export async function readSheet(
  spreadsheetId: string,
  tabName: string,
  maxRows?: number,
): Promise<SheetDataResult> {
  const targetId = spreadsheetId || DEFAULT_MIS_SPREADSHEET_ID;
  const PAGE = 5000;
  const wanted = maxRows && maxRows > 0 ? maxRows + 1 : Infinity;
  const all: any[][] = [];
  let startRow = 1;

  while (all.length < wanted) {
    const numRows = Math.min(PAGE, wanted - all.length);
    const res = await callAppsScript<any>('readTab', {
      spreadsheetId: targetId,
      tab: tabName,
      startRow,
      numRows: Number.isFinite(numRows) ? numRows : PAGE,
    });
    const values: any[][] = Array.isArray(res?.values)
      ? res.values
      : Array.isArray(res?.data)
        ? res.data
        : Array.isArray(res)
          ? res
          : [];
    all.push(...values);
    const total = Number(res?.totalRows ?? 0);
    startRow += values.length;
    if (
      values.length === 0 ||
      (total > 0 && startRow > total) ||
      (total === 0 && values.length < PAGE)
    ) {
      break;
    }
  }

  const [headerRow, ...rows] = all;
  const headers: string[] = (headerRow || []).map((c: any) =>
    c === null || c === undefined ? '' : String(c),
  );
  return { headers, rows };
}
