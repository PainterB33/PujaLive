import { type HttpInterceptorFn } from '@angular/common/http';
import { inject } from '@angular/core';
import { RuntimeConfigService } from '../config/runtime-config.service';

export const credentialsInterceptor: HttpInterceptorFn = (req, next) => {
  const runtimeConfig = inject(RuntimeConfigService);
  if (runtimeConfig.isCrossOrigin() && !req.withCredentials) {
    return next(req.clone({ withCredentials: true }));
  }
  return next(req);
};
