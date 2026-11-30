"""Exact ticket price for the differential test: base * 2^(elapsed / period), floored to wei.

Usage: python3 test/diff/price.py <base_wei> <elapsed_s> <period_s>
Prints the ABI encoding of the uint256 (as 0x hex) for Foundry's vm.ffi.
"""
import sys
from decimal import Decimal, getcontext

getcontext().prec = 100
base, elapsed, period = (int(a) for a in sys.argv[1:4])
x = Decimal(elapsed) / Decimal(period)
price = Decimal(base) * (Decimal(2) ** x)
print("0x" + format(int(price), "064x"))
