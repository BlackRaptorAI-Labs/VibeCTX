#!/usr/bin/python3
"""Installer probe; dormant kernel tunnels are permitted only without routes or addresses."""
import ipaddress
import errno
import json
import os
import pathlib
import pwd
import socket
import subprocess

DORMANT_KERNEL_DEVICES = frozenset((
    'tunl0', 'gre0', 'gretap0', 'erspan0', 'ip_vti0', 'ip6_vti0',
    'sit0', 'ip6tnl0', 'ip6gre0',
))


def isolated_linux_devices(devices_text, ipv4_routes, ipv6_routes):
    lines = devices_text.strip().splitlines()
    if len(lines) < 3 or 'Inter-' not in lines[0] or 'face' not in lines[1]:
        return False
    devices = [line.split(':', 1)[0].strip() for line in lines[2:]]
    if 'lo' not in devices or any(d != 'lo' and d not in DORMANT_KERNEL_DEVICES for d in devices):
        return False
    v4 = ipv4_routes.strip().splitlines()
    if not v4 or not v4[0].startswith('Iface'):
        return False
    if any(not line.split() or line.split()[0] != 'lo' for line in v4[1:]):
        return False
    for line in ipv6_routes.strip().splitlines():
        fields = line.split()
        if len(fields) != 10 or fields[-1] != 'lo':
            return False
    return True


def kernel_ipv6_unavailable():
    try:
        connection = socket.socket(socket.AF_INET6, socket.SOCK_STREAM)
    except OSError as error:
        return error.errno in (errno.EAFNOSUPPORT, errno.EPROTONOSUPPORT)
    connection.close()
    return False


def isolated_linux_procfs(read, has_assigned_ipv6, ipv6_unavailable):
    try:
        devices = read('/proc/self/net/dev')
        ipv4 = read('/proc/self/net/route')
        try:
            ipv6 = read('/proc/self/net/ipv6_route')
        except FileNotFoundError:
            if has_assigned_ipv6 or not ipv6_unavailable():
                return False
            ipv6 = ''
        return isolated_linux_devices(devices, ipv4, ipv6)
    except OSError:
        return False


def verify():
    assert os.getuid() == pwd.getpwnam('ci-personal').pw_uid != 0
    assert os.environ['VIBECTX_REQUIRE_NETWORK_ISOLATION'] == '1'
    addresses = json.loads(subprocess.check_output(['/usr/sbin/ip', '-j', 'address', 'show']))
    assigned = [a for interface in addresses for a in interface.get('addr_info', [])]
    assert any(a['local'] == '127.0.0.1' for a in assigned), 'Loopback address missing'
    assert all(ipaddress.ip_address(a['local']).is_loopback for a in assigned), 'Non-loopback address'
    assert isolated_linux_procfs(
        lambda path: pathlib.Path(path).read_text(),
        any(ipaddress.ip_address(a['local']).version == 6 for a in assigned),
        kernel_ipv6_unavailable,
    ), 'Unexpected devices, non-loopback routes, or unavailable route verification'
    connection = socket.socket()
    connection.settimeout(1)
    try:
        connection.connect(('1.1.1.1', 443))
    except OSError:
        pass
    else:
        raise AssertionError('Outbound connection unexpectedly succeeded')
    finally:
        connection.close()
    print('PASS: offline helper runs as ci-personal with isolated routes and no outbound connection.')


if __name__ == '__main__':
    verify()
