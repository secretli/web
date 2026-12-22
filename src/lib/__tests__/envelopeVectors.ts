/**
 * From spec/vectors/envelopes.json in secretli/format, which its library is
 * held to: envelopes this app can't make itself, sealed under one share secret.
 */
export const VECTOR_SHARE_SECRET = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
export const VECTOR_PASSWORD = "correct horse battery staple";

/** "version 2 with a password, unpadded", and the blob token it leads to. */
export const OLD_PASSWORD_ENVELOPE =
  "v2$QuBjEhrsGr3pvv9wRhlIac_NN4EVXt54$VE557SnLoKMsmPeMqQY5RT5MvzPF19Zfm3REcqH4hIoNaG9xCWQ4_J2X9o0EYPdUgFnpzE3Dc6MW6LVaFKP4I-Bu9diGeUB9pdJ9dQw4PWNO75NB23qMuOp2jl793KocSRohka4";
export const OLD_PASSWORD_BLOB_TOKEN = "NTy8bKx4HqQl5hYppfexV7RGrA0M3UbJueugqsVeG-w";

/** "a later derivation": a password derived with "scrypt-18". */
export const LATER_DERIVATION_ENVELOPE =
  "v3$fAFGt7D4_YOC1Laclek5sFIsE2u3B-KD$-UfKPTUduiGwMkxqTadwRIWb3Z9wRaULmkNCXC7X2Nok-sMd0-OzenYnVYrmX9kOsARolwVepX2ZEfWj5KhX5M7JL3ICqgzSoC2cjDQpC7kucgsUAqmfmqr6T9pNhKO_j67RUVBb0LwDBm57UzjrhseCLWIkjiBesLLwz0sLRr7Gdgo3G-cJfTF1fBgDTmgMXqO18BMBhIdt-LNrS1OaIB5m5t6uYhvhGT0CVNWECvDTD-Sr-7jCbCszS8EAwkLQ9qkuq7--qNwEyRCEziF02xLP7eQDBcj0Mbuh2UyTBQtHVoBtm5MozqyK-IehJIw0rI-heWCgAWNWS2mvd7UJbh1VU0ZNpLRzvfqnh7LawkmSrjcgcdoyHXVYZPI7g04LWjE_8SqfWhHNcIezp9Oc2F5CaSwqM55gGglblbc1dDLS5tdoTkeiqjVIyO-w6dngnDrRVZat_LQCrVYuWb-6MLjq2Q9INUElnwbBamazu3KRyZsmkuGImad0-XEP0aHYK3CTH4Dvg-z336D9h9BF0lBaGV4O8obG1Z4ncKd0Xqkm0B0uW2qGwvt9SifRG1EJjNmNOZE5Bz0Anu2wWrrDQCZAMcB3JvLOnRsU6FtkVh9JryiVZzSY4v68OvbNyLE7B-m8XaQxE0aFjmkFeIWZIpGX_MGuqSC_eelVq_Qv9H1CCB3OOUhNnNTrvAMrNV22";
