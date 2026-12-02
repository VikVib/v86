bits 16
org 0x7c00
cli
xor ax, ax
mov ds, ax
mov ss, ax
mov sp, 0x7000
mov eax, cr0
and eax, ~12
or eax, 2
mov cr0, eax
mov eax, cr4
or eax, 0x600
mov cr4, eax
mov dx, 0x3fb
mov al, 3
out dx, al

mov si, 16
.hot:
xor cx, cx
.loop:
call ops
loop .loop
dec si
jnz .hot
mov al, 'P'
jmp report

ops:
mov eax, 0x12340020
mov ebx, 0x56780021
xadd ax, bx
cmp eax, 0x12340041
jne fail
cmp ebx, 0x56780020
jne fail
mov word [0x8000], 0x41
cmpxchg word [0x8000], bx
jne fail
cmp word [0x8000], 0x20
jne fail
cmpxchg word [0x8000], bx
je fail
cmp eax, 0x12340020
jne fail
mov word [0x8fff], 0
add word [0x8fff], 1
sub word [0x8fff], 1
jnz fail

; Force generic lazy ZF via a call after producing flags.
mov word [0x8002], 0x8000
or word [0x8002], 0
call check_nonzero
xor word [0x8002], 0x8000
call check_zero

; Crossing-page read followed by arithmetic in the XMM register bank.
movups xmm0, [floats_a]
movups xmm1, [floats_b]
subps xmm0, xmm1
divps xmm0, xmm1
mulps xmm0, xmm1
addps xmm0, xmm1
movups [0x8ff8], xmm0
movups xmm2, [0x8ff8]
cmpeqps xmm2, [floats_a]
movmskps eax, xmm2
cmp eax, 15
jne fail

movupd xmm0, [doubles_a]
movupd xmm1, [doubles_b]
subpd xmm0, xmm1
divpd xmm0, xmm1
mulpd xmm0, xmm1
addpd xmm0, xmm1
cmpeqpd xmm0, [doubles_a]
movmskpd eax, xmm0
cmp eax, 3
jne fail
ret

check_nonzero:
jz fail
ret
check_zero:
jnz fail
ret
fail:
mov al, 'F'
report:
mov dx, 0x3f8
out dx, al
hlt
jmp $

align 16, db 0
floats_a: dd 10.0, -6.0, 0.0, 4.0
floats_b: dd 2.0, -2.0, 1.0, -4.0
doubles_a: dq 9.0, -5.0
doubles_b: dq 3.0, -1.0

times 510-($-$$) db 0
dw 0xaa55
