// SPDX-License-Identifier: MIT
/** Recognizes files that usually hold secrets, by name only. @module */

const EXAMPLE = /\.(example|sample|template|dist|defaults?)$/;
const NAMES = [
  /^\.env(\..+)?$/,
  /^.+\.env$/,
  /^\.envrc$/,
  /^\.dev\.vars(\..+)?$/,
  /^\.(npmrc|pypirc|netrc|pgpass|htpasswd|git-credentials|dockercfg)$/,
  /^_netrc$/,
  /^id_(rsa|dsa|ecdsa|ed25519)(_sk)?$/,
  /\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk|asc|gpg)$/,
  /\.(tfstate|tfstate\.backup|tfvars|tfvars\.json)$/,
  /^(credentials|secrets?)(\.(json|ya?ml|toml|ini|txt))?$/,
  /^(service[-_]?account|client_secret).*\.json$/,
  /^kubeconfig(\..+)?$/,
];

/** Whether a file's name suggests that it holds a secret. */
export function looksSecret(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  if (/(^|\/)\.(aws|docker|kube|ssh|gnupg)\//.test(path)) return true;
  return !EXAMPLE.test(name) && NAMES.some((pattern) => pattern.test(name));
}
