export const BPP9000_ALGO = 1;
export const BPP9000_MAX_SCORE = 8088;

export function isCanonicalBpp9000Nonce(nonce: string) {
    return /^01(?:0[1-9]|0a)00[0-9a-f]{58}$/i.test(nonce);
}
