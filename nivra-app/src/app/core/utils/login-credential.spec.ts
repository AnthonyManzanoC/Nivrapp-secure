import { of, throwError } from 'rxjs';
import { deriveLoginProof, loginProof, resolvedProof } from './login-credential';
import { createAccountIdentity, openAccountBackup, sealAccountBackup } from './account-identity';

describe('credentials are separate from encrypted account history', () => {
  const salt = 'AAAAAAAAAAAAAAAAAAAAAA==';
  const password = 'prueba-contraseña-21';
  const protocol = 'nivra-auth-v1';
  it('matches the .NET migration vector and cannot open the original password backup with authKey', async () => {
    const api = { post: jasmine.createSpy().and.returnValue(of({protocol, salt})) };
    const proof = await loginProof(api as any, password, 'login', '@fixture');
    expect(proof).toEqual({ password: '', authSalt: salt, authKey: 'CxKcSk9VW2XNopyCcHYc5EWm1JiypFg60yCa895ZLig=' });
    expect(JSON.stringify(api.post.calls.allArgs())).not.toContain(password);
    expect(await resolvedProof(proof, password, salt)).toBe(proof);
    await expectAsync(resolvedProof(proof, password, 'AQAAAAAAAAAAAAAAAAAAAA==')).toBeRejected();
    const identity = await createAccountIdentity('fixture');
    const backup = await sealAccountBackup(identity,password,'password');
    await expectAsync(openAccountBackup('fixture',identity.rootKey,backup,proof.authKey!,'password')).toBeRejected();
    expect((await openAccountBackup('fixture',identity.rootKey,backup,password,'password')).rootKey).toBe(identity.rootKey);
  });
  it('uses fresh salts on signup/reset; recognizes one explicit legacy transition', async () => {
    const api = { post: () => of({ protocol, salt:null }) };
    const first = await loginProof(api as any,password,'new');
    const second = await loginProof(api as any,password,'new');
    expect(first.authSalt).not.toEqual(second.authSalt);
    expect(first.authKey).not.toEqual(second.authKey);
    expect(first.password).toBe('');
    const migration = await loginProof(api as any,password,'login','@legacy');
    expect(migration.upgradeCredential).toBeTrue();
    expect((await resolvedProof(migration,password,salt)).password).toBe('');
    await expectAsync(resolvedProof(migration,password)).toBeRejected();
  });
  it('never retries with the password for an invalid challenge, rejected login or offline server', async () => {
    for (const response of [of({ protocol }), of({protocol,salt:'bad'}), of({protocol:'future',salt}),
      throwError(()=>({status:503})), throwError(()=>({status:401}))]) {
      const api = {post:jasmine.createSpy().and.returnValue(response),get:jasmine.createSpy()};
      await expectAsync(loginProof(api as any,password,'login','@fixture')).toBeRejected();
      expect(api.get).not.toHaveBeenCalled();
      expect(api.post).toHaveBeenCalledTimes(1);
    }
    await expectAsync(deriveLoginProof(password, 'bad-salt')).toBeRejected();
  });
  it('requires positive old-server confirmation when the challenge route does not exist', async () => {
    const api = {post:()=>throwError(()=>({status:404})),get:jasmine.createSpy().and.returnValues(
      of({version:'12.0.8', minimumCallProtocol:2}),of({version:'12.0.7',minimumCallProtocol:2}))};
    await expectAsync(loginProof(api as any,password,'login','@fixture')).toBeRejected();
    expect(await loginProof(api as any,password,'login','@fixture')).toEqual({password});
  });
});
