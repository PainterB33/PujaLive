import { inject } from '@angular/core';
import { type CanActivateFn, Router } from '@angular/router';
import { map } from 'rxjs/operators';
import { AuthService } from './auth.service';

/** Sends anonymous users to /login; restores the session first if needed. */
export const authGuard: CanActivateFn = (_route, state) => {
  const auth = inject(AuthService);
  const router = inject(Router);

  return auth
    .restore()
    .pipe(
      map(
        (user) =>
          user !== null || router.createUrlTree(['/login'], { queryParams: { next: state.url } }),
      ),
    );
};
