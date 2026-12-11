import { Routes } from '@angular/router';
import { authGuard } from './core/auth/auth.guard';
import { AuctionDetailComponent } from './features/auctions/auction-detail/auction-detail.component';
import { AuctionFormComponent } from './features/auctions/auction-form/auction-form.component';
import { AuctionListComponent } from './features/auctions/auction-list/auction-list.component';
import { MyAuctionsComponent } from './features/auctions/my-auctions/my-auctions.component';
import { LoginComponent } from './features/auth/login/login.component';
import { RegisterComponent } from './features/auth/register/register.component';
import { VerifyEmailComponent } from './features/auth/verify-email/verify-email.component';

export const routes: Routes = [
  { path: '', component: AuctionListComponent },
  { path: 'login', component: LoginComponent },
  { path: 'register', component: RegisterComponent },
  { path: 'verify-email', component: VerifyEmailComponent },
  { path: 'me/auctions', component: MyAuctionsComponent, canActivate: [authGuard] },
  { path: 'auctions/new', component: AuctionFormComponent, canActivate: [authGuard] },
  { path: 'auctions/:id/edit', component: AuctionFormComponent, canActivate: [authGuard] },
  { path: 'auctions/:id', component: AuctionDetailComponent },
  { path: '**', redirectTo: '' },
];
