#!/bin/sh
set -e
chown -R writer:writer /srv/exchange /outside
/usr/sbin/sshd -e -p 2222 \
    -o KexAlgorithms=diffie-hellman-group14-sha1 \
    -o Ciphers=aes128-cbc \
    -o MACs=hmac-md5 \
    -o HostKeyAlgorithms=ssh-rsa \
    -o HostKey=/etc/ssh/ssh_host_rsa_key
exec /usr/sbin/sshd -D -e
