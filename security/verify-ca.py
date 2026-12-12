#!/usr/bin/env python3
"""Inspect a built image without starting its application, before publishing."""
import argparse
import base64
import hashlib
import json
import pathlib
import re
import subprocess
import sys

TARGET = '86a1ecba089c4a8d3bbe2734c612ba341d813e043cf9e8a862cd5c57a36bbe6b'
BUNDLE = '/etc/ssl/certs/ca-certificates.crt'


def run(args, **kwargs):
    return subprocess.run(args, check=True, capture_output=True, **kwargs).stdout


def certificates(pem):
    result = []
    blocks = re.findall(rb'-----BEGIN CERTIFICATE-----(.*?)-----END CERTIFICATE-----', pem, re.S)
    if (not blocks or len(blocks) != pem.count(b'-----BEGIN CERTIFICATE-----')
            or len(blocks) != pem.count(b'-----END CERTIFICATE-----')):
        raise RuntimeError('Empty or malformed CA bundle')
    for block in blocks:
        der = base64.b64decode(b''.join(block.split()), validate=True)
        fingerprint = hashlib.sha256(der).hexdigest()
        subject = run(['openssl', 'x509', '-inform', 'DER', '-noout', '-subject',
                       '-nameopt', 'RFC2253'], input=der).decode().strip().split('=', 1)[1]
        is_g3 = fingerprint == TARGET
        if not is_g3 and re.search(r'(?:^|,)CN=emSign ECC Root CA - G3(?:,|$)', subject):
            raise RuntimeError('Unexpected G3 fingerprint')
        result.append({'fingerprint': fingerprint, 'subject': subject, 'g3': is_g3})
    return result


def inspect(image, platform):
    metadata = json.loads(run(['docker', 'image', 'inspect', image]))[0]
    # Resolve the image only once. Even if another job retags it, the report
    # will refer to the same local content that supplied the certificates.
    bundle = run(['docker', 'run', '--rm', '--network=none', '--read-only',
                  '--cap-drop=ALL', '--security-opt=no-new-privileges',
                  '--platform', platform, '--entrypoint', 'cat', metadata['Id'], BUNDLE])
    certs = certificates(bundle)
    env = dict(item.split('=', 1) for item in metadata['Config']['Env'] if '=' in item)
    return {
        'image': image, 'platform': platform, 'id': metadata['Id'], 'count': len(certs),
        'g3': any(c['g3'] for c in certs), 'certificates': certs,
        'bundle_sha256': hashlib.sha256(bundle).hexdigest(),
        # Both native TLS clients load SSL_CERT_FILE via rustls-native-certs.
        # An additional certificate directory would bypass this bundle check.
        'native_uses_bundle': env.get('SSL_CERT_FILE') == BUNDLE and not env.get('SSL_CERT_DIR'),
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('image')
    parser.add_argument('--platform', default='linux/amd64')
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--baseline', type=pathlib.Path)
    mode.add_argument('--record-baseline', action='store_true',
                      help='Record the previous image without approving it for publication')
    parser.add_argument('--output', type=pathlib.Path, required=True)
    args = parser.parse_args()
    current = inspect(args.image, args.platform)
    if args.baseline:
        old = json.loads(args.baseline.read_text())
        current.update(old_image=old['image'], old_count=old['count'], old_g3=old['g3'],
                       delta=current['count'] - old['count'])
        old_roots = {c['fingerprint']: c['subject'] for c in old['certificates']}
        new_roots = {c['fingerprint']: c['subject'] for c in current['certificates']}
        current['removed_roots'] = [old_roots[x] for x in sorted(old_roots.keys() - new_roots.keys())]
        current['added_roots'] = [new_roots[x] for x in sorted(new_roots.keys() - old_roots.keys())]
    current['verified'] = not args.record_baseline and not current['g3'] and current['native_uses_bundle']
    args.output.write_text(json.dumps(current, indent=2) + '\n')
    print(json.dumps({k: v for k, v in current.items() if k != 'certificates'}))
    if not args.record_baseline and not current['verified']:
        raise RuntimeError('G3 remains trusted or the native TLS clients have an unexpected CA source')


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print(f'CA verification failed: {error}', file=sys.stderr)
        sys.exit(1)
