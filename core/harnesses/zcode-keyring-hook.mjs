import { registerHooks } from 'node:module';

const keyringUrl = process.env.AGY_ZCODE_KEYRING_URL || '';

if (keyringUrl && typeof registerHooks === 'function') {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '@napi-rs/keyring') {
        return {
          url: keyringUrl,
          shortCircuit: true,
        };
      }
      return nextResolve(specifier, context);
    },
  });
}
