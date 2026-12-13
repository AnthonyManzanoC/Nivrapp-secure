import { Component } from '@angular/core';
import { RouterLink } from '@angular/router';
import { IonContent } from '@ionic/angular/standalone';
import { NotificationCheckComponent } from './notification-check.component';
import { TranslatePipe } from '../../core/pipes/translate.pipe';
@Component({ standalone: true, imports: [IonContent, RouterLink, NotificationCheckComponent, TranslatePipe],
  template: `<ion-content><main><a routerLink="/app/account">← {{ 'TABS.ACCOUNT' | translate:'Cuenta' }}</a><app-notification-check /></main></ion-content>`,
  styleUrls: ['./guide-viewport.scss'],
  styles: [`
    main {
      max-width: 820px;
      margin: auto;
      padding: 12px max(18px, var(--ion-safe-area-right, env(safe-area-inset-right, 0px)))
        calc(28px + var(--ion-safe-area-bottom, env(safe-area-inset-bottom, 0px)))
        max(18px, var(--ion-safe-area-left, env(safe-area-inset-left, 0px)));
    }
    a { color: var(--nivra-brand-2); display: inline-flex; align-items: center; min-height: 44px; margin-bottom: 12px; }
  `],
})
export class NotificationCheckPage {}
