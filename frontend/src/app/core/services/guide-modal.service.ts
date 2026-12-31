import { Injectable, signal } from '@angular/core';

export type GuideLang = 'en' | 'hi';

@Injectable({ providedIn: 'root' })
export class GuideModalService {
  readonly isOpen = signal(false);
  readonly lang = signal<GuideLang>('en');

  open(initialLang?: GuideLang): void {
    if (initialLang) {
      this.lang.set(initialLang);
    }
    this.isOpen.set(true);
  }

  close(): void {
    this.isOpen.set(false);
  }

  setLang(lang: GuideLang): void {
    this.lang.set(lang);
  }
}
