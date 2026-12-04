/* 16-bit boot sector. Paints VGA while executing a register/branch workload.
 * Emits 'R' when ready and 'K' after consuming a synthetic PS/2 keypress.
 */
.code16
.section .text
.global _start
_start:
    cli
    xorw %ax, %ax
    movw %ax, %ss
    movw $0x7c00, %sp
    movw %ax, %ds
    sti
    cld

    movw $0x0003, %ax
    int $0x10
    movw $0x0013, %ax
    int $0x10
    movw $0xa000, %ax
    movw %ax, %es

    movw $0x3fb, %dx
    movb $3, %al
    outb %al, %dx
    movb $'R', %al
    call serial
    movw $0x1111, %si

animate:
    pushw %si
    movw $4000, %cx
    movw $0x1234, %ax
    movw $0x5678, %bx
    movw $0x4242, %dx
compute:
    movb %ah, %bh
    addw %ax, %bx
    movb %bh, %dh
    rolw $1, %dx
    xorw %dx, %ax
    loop compute
    cmpw $0xa7ef, %ax
    jne bad_result

    popw %si
    addw $0x0101, %si
    movw %si, %ax
    xorw %di, %di
    movw $16000, %cx
    rep stosw

    movb $1, %ah
    int $0x16
    jz animate
    xorb %ah, %ah
    int $0x16
    movb $'K', %al
    call serial
    jmp animate
bad_result:
    cli
    hlt
    jmp bad_result
serial:
    movw $0x3f8, %dx
    outb %al, %dx
    ret

.org 510
.word 0xaa55
