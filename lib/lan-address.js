import { isIPv4 } from 'node:net';

export const privateIPv4 = value => isIPv4(value) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(value);
