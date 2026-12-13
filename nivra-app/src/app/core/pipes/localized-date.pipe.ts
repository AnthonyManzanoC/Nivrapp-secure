import { Pipe, PipeTransform, inject } from '@angular/core';
import { TranslateService } from '../services/translate.service';

const LOCALES: Record<string, string> = {
  es: 'es-CO', en: 'en-US', 'zh-Hans': 'zh-CN', hi: 'hi-IN',
  ar: 'ar', pt: 'pt-BR', ru: 'ru', ja: 'ja', fr: 'fr', de: 'de',
};

@Pipe({ name: 'localizedDate', standalone: true, pure: false })
export class LocalizedDatePipe implements PipeTransform {
  private static readonly formatters = new Map<string, Intl.DateTimeFormat>();
  private static readonly relativeDays = new Map<string, Intl.RelativeTimeFormat>();
  private readonly translate = inject(TranslateService);

  transform(value: string | number | Date | null | undefined, format: 'short' | 'shortTime' | 'medium' | 'mediumDate' | 'chatDay' = 'short'): string {
    if (value === null || value === undefined || value === '') return '';
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    const locale = LOCALES[this.translate.currentLanguage()] ?? 'en-US';
    if (format === 'chatDay') {
      const now = new Date();
      const localDay = (value: Date) => Date.UTC(value.getFullYear(), value.getMonth(), value.getDate());
      const daysAgo = (localDay(now) - localDay(date)) / 86_400_000;
      if (daysAgo === 0 || daysAgo === 1) {
        let relative = LocalizedDatePipe.relativeDays.get(locale);
        if (!relative) {
          relative = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
          LocalizedDatePipe.relativeDays.set(locale, relative);
        }
        return relative.format(-daysAgo, 'day');
      }
      if (daysAgo >= 2 && daysAgo < 7) {
        const key = locale + ':weekday';
        let weekday = LocalizedDatePipe.formatters.get(key);
        if (!weekday) {
          weekday = new Intl.DateTimeFormat(locale, { weekday: 'long' });
          LocalizedDatePipe.formatters.set(key, weekday);
        }
        return weekday.format(date);
      }
      format = 'mediumDate';
    }
    const cacheKey = `${locale}:${format}`;
    let formatter = LocalizedDatePipe.formatters.get(cacheKey);
    if (!formatter) {
      const options: Intl.DateTimeFormatOptions = format === 'shortTime'
        ? { hour: 'numeric', minute: '2-digit' }
        : format === 'mediumDate'
          ? { year: 'numeric', month: 'short', day: 'numeric' }
        : format === 'medium'
          ? { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }
          : { year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' };
      formatter = new Intl.DateTimeFormat(locale, options);
      LocalizedDatePipe.formatters.set(cacheKey, formatter);
    }
    return formatter.format(date);
  }
}
