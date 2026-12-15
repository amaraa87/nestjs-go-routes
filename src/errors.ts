import {
  BadGatewayException,
  GatewayTimeoutException,
  HttpException,
  ServiceUnavailableException,
} from '@nestjs/common';

// Messages are sent to clients, so none of them carries internal details.

/** The Go process is not running. Status 503. */
export class GoUnavailableException extends ServiceUnavailableException {
  constructor() {
    super('The service is temporarily unavailable');
  }
}

/** Go answered with something the bridge cannot pass on. Status 502. */
export class GoBadResponseException extends BadGatewayException {
  constructor() {
    super('The upstream handler returned an invalid response');
  }
}

/** The handler did not finish within `timeoutMs`. Status 504. */
export class GoTimeoutException extends GatewayTimeoutException {
  constructor() {
    super('The upstream handler timed out');
  }
}

/** The caller's signal was aborted, normally because the client went away. Status 499. */
export class GoCallAbortedException extends HttpException {
  constructor() {
    super('Client closed request', 499);
  }
}
