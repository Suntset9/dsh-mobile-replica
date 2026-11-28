export function assertDomain(domain) {
  if (typeof domain !== 'string' || domain.length > 253 || !domain.includes('.') ||
      !domain.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
      !/\.[a-z]{2,63}$/.test(domain)) throw new Error('请输入小写的完整域名');
}

// Both HTTPS entry points expose the same mobile routes. The settings panel stays on the Mac.
export function mobileSite(address, upstreamPort, directives = '') {
  return `${address} {
${directives}
	route {
		@panel path /m/panel /m/panel/* /m/settings.html /m/settings.js /m/settings.css
		respond @panel 403
		@shell path /m /m/*
		handle @shell {
			encode zstd gzip
			reverse_proxy 127.0.0.1:${upstreamPort} {
				header_up -Accept-Encoding
				transport http {
					compression off
				}
			}
		}
		@mobile path /api/m/v1/* /ext/*
		handle @mobile {
			reverse_proxy 127.0.0.1:${upstreamPort}
		}
		respond 404
	}
}
`;
}
