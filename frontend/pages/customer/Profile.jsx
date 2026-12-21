import { usePasswordPolicy } from '../../hooks/usePasswordPolicy.js';
import { passwordPolicyError, passwordRequirementsText } from '../../utils/passwordPolicy.js';
﻿import React, { useEffect, useRef, useState } from 'react';
import { User, Mail, Phone, Lock, Eye, EyeOff, Save, Check, AlertCircle, Shield, Camera, Trash2, AlertTriangle, Download } from 'lucide-react';
import { Link } from 'react-router-dom';
import { updateProfile, uploadProfileAvatar, changePassword, setLocalPassword, setup2FA, verify2FA, disable2FA, deleteAccount, exportMyData, getAuthAvailability } from '../../services/api';
import AccountLayout from '../../components/customer/AccountLayout';
import Modal from '../../components/owner/Modal';
import PhoneVerification from '../../components/customer/PhoneVerification';
import { clearCurrentAuthUser, getCurrentAuthUser, setCurrentAuthUser, subscribeAuthChanges } from '../../services/authSession';
import { isValidPhilippineMobile, normalizePhilippineMobile } from '../../utils/phone.js';

const ALLOWED_AVATAR_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_AVATAR_BYTES = 2 * 1024 * 1024;
const PROFILE_EMAIL_REGEX = /^(?=.{1,254}$)(?=.{1,64}@)(?!.*\.\.)[A-Za-z0-9](?:[A-Za-z0-9._%+-]{0,62}[A-Za-z0-9])?@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/;

const normalizePhoneInput = normalizePhilippineMobile;

const Profile = () => {
  const { policy, refreshPolicy } = usePasswordPolicy();
  const [user, setUser] = useState(() => getCurrentAuthUser());

  const [form, setForm] = useState({ name: user?.name || '', email: user?.email || '', phone: user?.phone || '' });
  const [passData, setPassData] = useState({ current: '', new: '', confirm: '' });
  const [passwordVisibility, setPasswordVisibility] = useState({ current: false, new: false, confirm: false });
  const [message, setMessage] = useState('');
  const [messageType, setMessageType] = useState('');
  const [passMessage, setPassMessage] = useState('');
  const [loading, setLoading] = useState(false);
  const [fieldErrors, setFieldErrors] = useState({});
  const [passLoading, setPassLoading] = useState(false);
  const [twoFASetup, setTwoFASetup] = useState(null);
  const [totpCode, setTotpCode] = useState('');
  const [twoFAEnabled, setTwoFAEnabled] = useState(user?.two_factor_enabled || false);
  const [recoveryCodes, setRecoveryCodes] = useState([]);
  const [twoFAAvailable, setTwoFAAvailable] = useState(null);
  const [twoFAPassword, setTwoFAPassword] = useState('');
  const [twoFADisablePassword, setTwoFADisablePassword] = useState('');
  const [twoFAAction, setTwoFAAction] = useState('');
  const [twoFAMessage, setTwoFAMessage] = useState('');
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [deleteConfirmText, setDeleteConfirmText] = useState('');
  const [deletePassword, setDeletePassword] = useState('');
  const [deleteLoading, setDeleteLoading] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const [deleteSuccess, setDeleteSuccess] = useState('');
  const [exportLoading, setExportLoading] = useState(false);
  const [exportError, setExportError] = useState('');
  const [avatarFile, setAvatarFile] = useState(null);
  const [avatarPreview, setAvatarPreview] = useState(user?.avatar || '');
  const [avatarError, setAvatarError] = useState('');
  const [avatarUploading, setAvatarUploading] = useState(false);
  const avatarInputRef = useRef(null);
  const deleteTriggerRef = useRef(null);
  const hasLocalPassword = user?.has_local_password ?? !user?.oauth_provider;
  const isGoogleManagedEmail = Boolean(user?.email_managed_by_google);
  const oauthProviderLabel = user?.oauth_provider === 'facebook' ? 'Facebook' : 'Google';

  const saveAuthUser = (nextUser) => {
    setCurrentAuthUser(nextUser);
    setUser(nextUser);
  };

  useEffect(() => (
    subscribeAuthChanges(() => {
      const nextUser = getCurrentAuthUser();
      setUser(nextUser);
      if (nextUser) {
        setForm({
          name: nextUser.name || '',
          email: nextUser.email || '',
          phone: nextUser.phone || '',
        });
        setTwoFAEnabled(Boolean(nextUser.two_factor_enabled));
      }
    })
  ), []);

  useEffect(() => {
    if (!avatarFile) {
      setAvatarPreview(user?.avatar || '');
    }
  }, [user?.avatar, avatarFile]);

  useEffect(() => {
    getAuthAvailability()
      .then((availability) => setTwoFAAvailable(Boolean(availability?.two_factor?.available)))
      .catch(() => setTwoFAAvailable(false));
  }, []);

  useEffect(() => () => {
    if (avatarPreview?.startsWith('blob:')) {
      URL.revokeObjectURL(avatarPreview);
    }
  }, [avatarPreview]);

  const closeDeleteModal = () => {
    if (deleteLoading || deleteSuccess) return;
    setShowDeleteModal(false);
    setDeleteConfirmText('');
    setDeletePassword('');
    setDeleteError('');
  };

  const validateProfileForm = () => {
    const nextErrors = {};
    const trimmedName = form.name.trim();
    const trimmedEmail = form.email.trim().toLowerCase();
    const rawPhone = form.phone.trim();
    const normalizedPhone = normalizePhoneInput(rawPhone);

    if (!trimmedName) {
      nextErrors.name = 'Name is required.';
    } else if (trimmedName.length < 2) {
      nextErrors.name = 'Name must be at least 2 characters.';
    } else if (trimmedName.length > 100) {
      nextErrors.name = 'Name must be 100 characters or fewer.';
    }

    if (!trimmedEmail) {
      nextErrors.email = 'Email is required.';
    } else if (!PROFILE_EMAIL_REGEX.test(trimmedEmail)) {
      nextErrors.email = 'Enter a valid email address.';
    }

    if (rawPhone) {
      if (normalizedPhone.length > 13) {
        nextErrors.phone = 'Phone number must not exceed 13 characters.';
      } else if (!isValidPhilippineMobile(normalizedPhone)) {
        nextErrors.phone = 'Enter a valid phone number (09XXXXXXXXX, 639XXXXXXXXX, or +639XXXXXXXXX).';
      }
    }

    return {
      nextErrors,
      sanitized: {
        name: trimmedName,
        email: trimmedEmail,
        phone: normalizedPhone,
      },
    };
  };

  const resetAvatarInput = () => {
    if (avatarInputRef.current) {
      avatarInputRef.current.value = '';
    }
  };

  const handleAvatarChange = (event) => {
    const file = event.target.files?.[0];
    setAvatarError('');

    if (!file) return;

    if (!ALLOWED_AVATAR_TYPES.has(file.type)) {
      setAvatarFile(null);
      resetAvatarInput();
      setAvatarError('Use a JPG, PNG, or WEBP image.');
      return;
    }

    if (file.size > MAX_AVATAR_BYTES) {
      setAvatarFile(null);
      resetAvatarInput();
      setAvatarError('Image must be 2 MB or smaller.');
      return;
    }

    if (avatarPreview?.startsWith('blob:')) {
      URL.revokeObjectURL(avatarPreview);
    }

    setAvatarFile(file);
    setAvatarPreview(URL.createObjectURL(file));
  };

  const clearPendingAvatar = () => {
    if (avatarPreview?.startsWith('blob:')) {
      URL.revokeObjectURL(avatarPreview);
    }
    setAvatarFile(null);
    setAvatarPreview(user?.avatar || '');
    setAvatarError('');
    resetAvatarInput();
  };

  const handleProfileUpdate = async (e) => {
    e.preventDefault();

    const sanitizedInput = {
      name: form.name.trim(),
      email: form.email.trim().toLowerCase(),
      phone: normalizePhoneInput(form.phone),
    };
    const currentProfile = {
      name: String(user?.name || '').trim(),
      email: String(user?.email || '').trim().toLowerCase(),
      phone: normalizePhoneInput(user?.phone || ''),
    };
    const hasProfileChanges = (
      sanitizedInput.name !== currentProfile.name ||
      sanitizedInput.email !== currentProfile.email ||
      sanitizedInput.phone !== currentProfile.phone
    );
    const hasAvatarChange = Boolean(avatarFile);

    setFieldErrors({});
    setMessage('');
    setMessageType('');
    setAvatarError('');

    if (!hasProfileChanges && !hasAvatarChange) {
      setMessageType('success');
      setMessage('No changes to save.');
      return;
    }

    if (hasAvatarChange && !hasProfileChanges) {
      setLoading(true);
      setAvatarUploading(true);
      try {
        const avatarUrl = await uploadProfileAvatar(avatarFile);
        const saved = { ...user, avatar: avatarUrl };
        saveAuthUser(saved);
        setAvatarFile(null);
        setAvatarPreview(avatarUrl || '');
        resetAvatarInput();
        setMessageType('success');
        setMessage('Profile picture updated successfully.');
      } catch (err) {
        setAvatarError(err.message || 'Failed to upload profile picture.');
        setMessageType('error');
        setMessage(err.message || 'Failed to update profile picture.');
      } finally {
        setAvatarUploading(false);
        setLoading(false);
      }
      return;
    }

    const { nextErrors, sanitized } = validateProfileForm();
    setFieldErrors(nextErrors);

    if (Object.keys(nextErrors).length > 0) {
      setMessageType('error');
      setMessage('Please correct the highlighted fields.');
      return;
    }

    setLoading(true);
    try {
      let avatarUrl = user?.avatar || null;
      if (avatarFile) {
        setAvatarUploading(true);
        avatarUrl = await uploadProfileAvatar(avatarFile);
      }

      const profileUpdateResult = await updateProfile(user?.id, { ...sanitized, avatar: avatarUrl });
      const updated = profileUpdateResult?.user || {};
      const saved = { ...user, ...updated };
      saveAuthUser(saved);
      setForm({
        name: updated.name || '',
        email: updated.email || '',
        phone: updated.phone || '',
      });
      setAvatarFile(null);
      setAvatarPreview(updated.avatar || '');
      resetAvatarInput();
      setFieldErrors({});
      setMessageType('success');

      if (profileUpdateResult?.requiresEmailVerification) {
        const pendingEmail = profileUpdateResult?.pending_email || sanitized.email;
        setMessage(profileUpdateResult?.message || `Profile updated. Please verify your new email address (${pendingEmail}) to complete the change.`);
      } else {
        setMessage(profileUpdateResult?.message || 'Profile updated successfully.');
      }
    } catch (err) {
      setFieldErrors(err.fieldErrors || {});
      if ((err.message || '').toLowerCase().includes('profile picture') || (err.message || '').toLowerCase().includes('image')) {
        setAvatarError(err.message || 'Failed to upload profile picture.');
      }
      setMessageType('error');
      setMessage(err.message || 'Failed to update profile.');
    } finally {
      setAvatarUploading(false);
      setLoading(false);
    }
  };

  const handlePasswordChange = async (e) => {
    e.preventDefault();
    if ((hasLocalPassword && !passData.current) || !passData.new || !passData.confirm) {
      setPassMessage(hasLocalPassword
        ? 'Current password, new password, and confirmation are required.'
        : 'New password and confirmation are required.');
      return;
    }

    if (passData.new !== passData.confirm) {
      setPassMessage('');
      return;
    }

    if (hasLocalPassword && passData.new === passData.current) {
      setPassMessage('New password must be different from your current password.');
      return;
    }

    setPassLoading(true);
    setPassMessage('');
    try {
      const policyError = passwordPolicyError(passData.new, await refreshPolicy());
      if (policyError) { setPassMessage(policyError); return; }
      if (hasLocalPassword) {
        await changePassword(passData.current, passData.new);
        setPassMessage('Password changed successfully');
      } else {
        await setLocalPassword(passData.new);
        const saved = { ...user, has_local_password: true };
        saveAuthUser(saved);
        setPassMessage('Local password set successfully. Your Google/Facebook password was not changed.');
      }
      setPassData({ current: '', new: '', confirm: '' });
    } catch (err) {
      setPassMessage(err.message || 'Failed to change password');
    } finally { setPassLoading(false); }
  };

  const handle2FASetup = async () => {
    setTwoFAAction('setup');
    setTwoFAMessage('');
    try {
      const data = await setup2FA(twoFAPassword);
      setTwoFASetup(data);
      setTwoFAPassword('');
      setTwoFAMessage('Scan the QR code and enter a current code to finish enabling 2FA.');
    } catch (error) {
      setTwoFAMessage(error.message || 'Two-factor setup could not be started.');
    } finally {
      setTwoFAAction('');
    }
  };

  const togglePasswordVisibility = (field) => {
    setPasswordVisibility((current) => ({ ...current, [field]: !current[field] }));
  };

  const handle2FAVerify = async () => {
    setTwoFAAction('verify');
    setTwoFAMessage('');
    try {
      const result = await verify2FA(totpCode);
      setRecoveryCodes(Array.isArray(result?.recovery_codes) ? result.recovery_codes : []);
      setTwoFAEnabled(true);
      setTwoFASetup(null);
      setTotpCode('');
      const saved = { ...user, two_factor_enabled: true };
      saveAuthUser(saved);
      setTwoFAMessage('Two-factor authentication enabled successfully.');
    } catch (error) {
      setTwoFAMessage(error.message || 'The authentication code could not be verified.');
    } finally {
      setTwoFAAction('');
    }
  };

  const handle2FADisable = async () => {
    setTwoFAAction('disable');
    setTwoFAMessage('');
    try {
      await disable2FA(twoFADisablePassword);
      setTwoFAEnabled(false);
      setTwoFADisablePassword('');
      const saved = { ...user, two_factor_enabled: false };
      saveAuthUser(saved);
      setTwoFAMessage('Two-factor authentication disabled.');
    } catch (error) {
      setTwoFAMessage(error.message || 'Two-factor authentication could not be disabled.');
    } finally {
      setTwoFAAction('');
    }
  };

  const handleDeleteAccount = async () => {
    if (deleteConfirmText !== 'DELETE') return;
    if (hasLocalPassword && !deletePassword) {
      setDeleteError('Password is required to confirm account deletion');
      return;
    }
    setDeleteLoading(true);
    setDeleteError('');
    setDeleteSuccess('');
    try {
      await deleteAccount({ password: hasLocalPassword ? deletePassword : '', confirmation: deleteConfirmText });
      setDeleteSuccess('Account deleted successfully. Redirecting to sign in...');
      window.setTimeout(() => {
        clearCurrentAuthUser();
        window.location.href = '/#/login';
      }, 900);
    } catch (err) {
      setDeleteError(err.message || 'Failed to delete account');
    } finally {
      setDeleteLoading(false);
    }
  };

  const handleExportData = async () => {
    setExportLoading(true);
    try {
      const data = await exportMyData();
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `10thwest-my-data-${Date.now()}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch (err) {
      setExportError(err.message || 'Failed to export data');
      setTimeout(() => setExportError(''), 5000);
    } finally {
      setExportLoading(false);
    }
  };

  if (!user) return null;

  const savedPhone = normalizePhoneInput(user.phone || '');
  const currentPhone = normalizePhoneInput(form.phone || '');
  const displayName = String(user.name || '').trim() || String(user.email || '').split('@')[0] || 'Customer';

  return (
    <AccountLayout>
      <div className="space-y-6">
        <header>
          <h2 className="font-display text-2xl font-bold text-slate-950">My profile</h2>
          <p className="mt-1 text-sm text-slate-600">Manage your account, sign-in security, and privacy choices.</p>
        </header>
        <p className="text-xs font-bold uppercase tracking-widest text-slate-500">Account</p>
        <div className="bg-white rounded-xl border border-slate-200 p-6 shadow-sm">
          <h2 className="font-display font-semibold text-lg text-gray-900 mb-6 flex items-center gap-2"><User size={20} className="text-slate-700" /> Personal Information</h2>

          <div className="flex items-start gap-4 mb-6 pb-6 border-b border-slate-200">
            <div className="relative shrink-0">
              {avatarPreview ? (
                <img
                  src={avatarPreview}
                  alt={displayName}
                  className="w-16 h-16 rounded-full object-cover border border-slate-200 bg-gray-100"
                />
              ) : (
                <div className="w-16 h-16 bg-slate-100 text-slate-900 rounded-full flex items-center justify-center text-2xl font-bold font-display">
                  {displayName.charAt(0).toUpperCase()}
                </div>
              )}
              <button
                type="button"
                onClick={() => avatarInputRef.current?.click()}
                className="absolute -bottom-2 -right-2 flex h-11 w-11 items-center justify-center rounded-full bg-gray-900 text-white shadow-sm transition-colors hover:bg-gray-700"
                aria-label="Upload profile picture"
              >
                <Camera size={18} />
              </button>
              <input
                ref={avatarInputRef}
                type="file"
                accept="image/jpeg,image/png,image/webp"
                className="hidden"
                onChange={handleAvatarChange}
              />
            </div>
            <div className="min-w-0">
              <p className="font-semibold text-gray-900">{displayName}</p>
              <p className="text-sm text-gray-500">{user.email}</p>
              <p className="text-xs text-gray-500 mt-1">JPG, PNG, or WEBP up to 2 MB.</p>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => avatarInputRef.current?.click()}
                  className="px-3 py-1.5 text-xs font-medium text-white bg-gray-900 hover:bg-gray-700 rounded-lg transition-colors duration-500"
                >
                  {avatarFile ? 'Choose Different Image' : 'Upload Image'}
                </button>
                {avatarFile && (
                  <button
                    type="button"
                    onClick={clearPendingAvatar}
                    className="px-3 py-1.5 text-xs font-medium text-gray-600 border border-slate-300 hover:bg-gray-100 rounded-lg transition-colors duration-500"
                  >
                    Cancel Preview
                  </button>
                )}
              </div>
              {avatarFile && <p className="text-xs text-amber-600 mt-2">Preview ready. Save changes to apply this profile picture.</p>}
              {avatarError && <p className="text-xs text-red-500 mt-2">{avatarError}</p>}
            </div>
          </div>

          {message && (
            <div className={`mb-4 p-3 rounded-lg text-sm flex items-center gap-2 ${messageType === 'success' ? 'bg-green-50 text-green-600 border border-green-200' : 'bg-red-500/10 text-red-500 border border-red-200'}`}>
              {messageType === 'success' ? <Check size={16} /> : <AlertCircle size={16} />} {message}
            </div>
          )}

          <form onSubmit={handleProfileUpdate} className="space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label htmlFor="profile-name" className="block text-sm font-medium text-gray-700 mb-1">Full Name</label>
                <div className="relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500">
                    <User size={16} />
                  </span>
                  <input
                    id="profile-name"
                    type="text"
                    value={form.name}
                    onChange={(e) => {
                      setForm((prev) => ({ ...prev, name: e.target.value }));
                      setFieldErrors((prev) => ({ ...prev, name: '' }));
                    }}
                    className={`w-full bg-white text-gray-900 pl-10 pr-3 py-2.5 border rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-red-500 ${fieldErrors.name ? 'border-red-400' : 'border-slate-300'}`}
                    placeholder="Your full name"
                    autoComplete="name"
                  />
                </div>
                {fieldErrors.name && <p className="mt-1 text-xs text-red-500">{fieldErrors.name}</p>}
              </div>
              <div>
                <label htmlFor="profile-email" className="block text-sm font-medium text-gray-700 mb-1">Email Address</label>
                <div className="relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500">
                    <Mail size={16} />
                  </span>
                  <input
                    id="profile-email"
                    type="email"
                    value={form.email}
                    readOnly={isGoogleManagedEmail}
                    aria-readonly={isGoogleManagedEmail}
                    onChange={(e) => {
                      setForm((prev) => ({ ...prev, email: e.target.value }));
                      setFieldErrors((prev) => ({ ...prev, email: '' }));
                    }}
                    className={`w-full text-gray-900 pl-10 pr-3 py-2.5 border rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-red-500 ${isGoogleManagedEmail ? 'cursor-not-allowed bg-slate-100 text-slate-600' : 'bg-white'} ${fieldErrors.email ? 'border-red-400' : 'border-slate-300'}`}
                    placeholder="you@example.com"
                    autoComplete="email"
                  />
                </div>
                {fieldErrors.email && <p className="mt-1 text-xs text-red-500">{fieldErrors.email}</p>}
                {isGoogleManagedEmail && (
                  <p className="mt-1 text-xs text-gray-500">Your email address is linked to your Google account and cannot be changed here.</p>
                )}
              </div>
            </div>
            <div>
              <label htmlFor="profile-phone" className="block text-sm font-medium text-gray-700 mb-1">Phone Number</label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500">
                  <Phone size={16} />
                </span>
                <input
                  id="profile-phone"
                  type="tel"
                  value={form.phone}
                  onChange={(e) => {
                    setForm((prev) => ({ ...prev, phone: e.target.value }));
                    setFieldErrors((prev) => ({ ...prev, phone: '' }));
                  }}
                  className={`w-full bg-white text-gray-900 pl-10 pr-3 py-2.5 border rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-red-500 ${fieldErrors.phone ? 'border-red-400' : 'border-slate-300'}`}
                  placeholder="+63 912 345 6789"
                  autoComplete="tel"
                  maxLength={16}
                />
              </div>
              {fieldErrors.phone && <p className="mt-1 text-xs text-red-500">{fieldErrors.phone}</p>}
              {!fieldErrors.phone && <p className="mt-1 text-xs text-gray-500">Accepted: 09XXXXXXXXX, 639XXXXXXXXX, or +639XXXXXXXXX. Saved as +63.</p>}
              <PhoneVerification savedPhone={savedPhone} currentPhone={currentPhone} />
            </div>
            <button
              type="submit"
              disabled={loading || avatarUploading}
              className="px-6 py-2.5 bg-orange-600 hover:bg-orange-500 disabled:bg-gray-300 text-slate-950 text-sm font-medium rounded-lg transition-colors duration-500 flex items-center gap-2"
            >
              {loading || avatarUploading ? <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" /> : <Save size={16} />}
              {avatarUploading ? 'Uploading Image...' : loading ? 'Saving...' : 'Save Changes'}
            </button>
          </form>
        </div>

        <p className="text-xs font-bold uppercase tracking-widest text-slate-500">Security</p>
        <div className="bg-white rounded-xl border border-slate-200 p-6 shadow-sm">
          <h2 className="font-display font-semibold text-lg text-gray-900 mb-3 flex items-center gap-2"><Lock size={20} className="text-slate-700" /> {hasLocalPassword ? 'Change Password' : 'Set Local Password'}</h2>
          {user?.oauth_provider && (
            <p className="mb-5 rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm leading-6 text-slate-800">
              This account uses {oauthProviderLabel} sign-in. {hasLocalPassword
                ? `Changing this password affects only your 10th West Moto account, not your ${oauthProviderLabel} password.`
                : `To use a local password, set one for this system account only. This will not change your ${oauthProviderLabel} password.`}
            </p>
          )}
          {passMessage && (
            <div className={`mb-4 p-3 rounded-lg text-sm flex items-center gap-2 ${passMessage.includes('success') ? 'bg-green-50 text-green-600 border border-green-200' : 'bg-red-500/10 text-red-500 border border-red-200'}`}>
              {passMessage.includes('success') ? <Check size={16} /> : <AlertCircle size={16} />} {passMessage}
            </div>
          )}
          <form onSubmit={handlePasswordChange} className="space-y-4">
            {hasLocalPassword && <div>
              <label htmlFor="profile-current-password" className="block text-sm font-medium text-gray-700 mb-1">Current Password</label>
              <div className="relative">
                <input id="profile-current-password" type={passwordVisibility.current ? 'text' : 'password'} value={passData.current} onChange={e => setPassData(p => ({ ...p, current: e.target.value }))} required autoComplete="current-password"
                  className="w-full px-3 py-2.5 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-red-500 pr-12" />
                <button type="button" onClick={() => togglePasswordVisibility('current')} className="absolute right-0 top-1/2 grid h-11 w-11 -translate-y-1/2 place-items-center text-gray-500" aria-label={passwordVisibility.current ? 'Hide current password' : 'Show current password'}>
                  {passwordVisibility.current ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </div>
            </div>}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label htmlFor="profile-new-password" className="block text-sm font-medium text-gray-700 mb-1">New Password</label>
                <div className="relative">
                  <input id="profile-new-password" type={passwordVisibility.new ? 'text' : 'password'} value={passData.new} onChange={e => setPassData(p => ({ ...p, new: e.target.value }))} required autoComplete="new-password"
                    className="w-full px-3 py-2.5 pr-12 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-red-500" />
                  <button type="button" onClick={() => togglePasswordVisibility('new')} className="absolute right-0 top-1/2 grid h-11 w-11 -translate-y-1/2 place-items-center text-gray-500" aria-label={passwordVisibility.new ? 'Hide new password' : 'Show new password'}>
                    {passwordVisibility.new ? <EyeOff size={16} /> : <Eye size={16} />}
                  </button>
                </div>
                <p className="mt-1 text-xs text-gray-500">{passwordRequirementsText(policy)}</p>
              </div>
              <div>
                <label htmlFor="profile-confirm-password" className="block text-sm font-medium text-gray-700 mb-1">Confirm New Password</label>
                <div className="relative">
                  <input id="profile-confirm-password" type={passwordVisibility.confirm ? 'text' : 'password'} value={passData.confirm} onChange={e => setPassData(p => ({ ...p, confirm: e.target.value }))} required autoComplete="new-password"
                    className={`w-full px-3 py-2.5 pr-12 border rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-red-500 ${passData.confirm && passData.new !== passData.confirm ? 'border-red-400' : 'border-slate-300'}`} />
                  <button type="button" onClick={() => togglePasswordVisibility('confirm')} className="absolute right-0 top-1/2 grid h-11 w-11 -translate-y-1/2 place-items-center text-gray-500" aria-label={passwordVisibility.confirm ? 'Hide password confirmation' : 'Show password confirmation'}>
                    {passwordVisibility.confirm ? <EyeOff size={16} /> : <Eye size={16} />}
                  </button>
                </div>
                <p role="status" className={`mt-1 text-xs ${passData.new === passData.confirm ? 'text-green-700' : 'text-red-600'}`}>
                  {passData.confirm && (passData.new === passData.confirm ? 'Passwords match' : 'Passwords do not match')}
                </p>
              </div>
            </div>
            <button type="submit" disabled={passLoading}
              className="px-6 py-2.5 bg-gray-900 hover:bg-gray-800 disabled:bg-gray-300 text-white text-sm font-medium rounded-lg transition-colors duration-500">
              {passLoading ? (hasLocalPassword ? 'Updating...' : 'Setting...') : (hasLocalPassword ? 'Update Password' : 'Set Local Password')}
            </button>
          </form>
        </div>

        <div className="bg-white rounded-xl border border-slate-200 p-6 shadow-sm">
          <h2 className="font-display font-semibold text-lg text-gray-900 mb-4 flex items-center gap-2"><Shield size={20} className="text-slate-700" /> Two-Factor Authentication</h2>
          {twoFAMessage && (
            <div role="status" className={`mb-4 rounded-lg border p-3 text-sm ${twoFAMessage.toLowerCase().includes('success') || twoFAMessage.toLowerCase().includes('scan') || twoFAMessage.toLowerCase().includes('disabled') ? 'border-green-200 bg-green-50 text-green-700' : 'border-red-200 bg-red-50 text-red-700'}`}>
              {twoFAMessage}
            </div>
          )}
          {recoveryCodes.length > 0 && (
            <div className="mb-4 rounded-lg border border-amber-300 bg-amber-50 p-4">
              <p className="font-semibold text-amber-900">Save these recovery codes now. They will not be shown again.</p>
              <div className="mt-2 grid grid-cols-2 gap-1 font-mono text-sm text-amber-950">
                {recoveryCodes.map((code) => <span key={code}>{code}</span>)}
              </div>
              <button type="button" onClick={() => setRecoveryCodes([])} className="mt-3 text-sm underline">I saved them</button>
            </div>
          )}
          {twoFAAvailable === false ? (
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-4">
              <p className="text-sm font-medium text-gray-700">Two-factor authentication is not configured yet.</p>
              <p className="mt-1 text-xs text-gray-500">Contact support before relying on this account protection.</p>
            </div>
          ) : twoFAEnabled ? (
            <div className="flex flex-col gap-4 p-4 bg-green-50 rounded-lg sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-center gap-3">
                <Check size={20} className="text-green-600" />
                <div>
                  <p className="text-sm font-medium text-green-700">2FA is enabled</p>
                  <p className="text-xs text-green-600">Your account is protected with two-factor authentication.</p>
                </div>
              </div>
              <div className="flex flex-col gap-2 sm:w-64">
                <input
                  type="password"
                  value={twoFADisablePassword}
                  onChange={(event) => setTwoFADisablePassword(event.target.value)}
                  placeholder="Current password"
                  autoComplete="current-password"
                  className="w-full rounded-lg border border-green-200 bg-white px-3 py-2 text-sm text-gray-900 focus:outline-none focus:ring-2 focus:ring-red-500"
                />
                <button onClick={handle2FADisable} disabled={twoFAAction !== '' || (!user?.oauth_provider && !twoFADisablePassword)} className="px-4 py-2 text-sm text-red-500 hover:bg-red-500/10 border border-red-200 rounded-lg transition-colors duration-500 disabled:cursor-not-allowed disabled:opacity-50">
                  {twoFAAction === 'disable' ? 'Disabling...' : 'Disable 2FA'}
                </button>
              </div>
            </div>
          ) : twoFASetup ? (
            <div className="space-y-4">
              <p className="text-sm text-gray-600">Scan the QR code below with your authenticator app, then enter the verification code.</p>
              <div className="flex justify-center p-4 bg-gray-100 rounded-lg">
                <img src={twoFASetup.qrCode} alt="2FA QR Code" className="w-48 h-48" />
              </div>
              <div className="flex gap-2">
                <input type="text" value={totpCode} onChange={e => setTotpCode(e.target.value.replace(/\D/g, ''))} maxLength={6} placeholder="000000"
                  className="flex-1 px-3 py-2.5 border border-slate-300 rounded-lg text-sm text-center tracking-wider font-mono focus:outline-none focus:ring-2 focus:ring-red-500" />
                <button onClick={handle2FAVerify} disabled={totpCode.length !== 6 || twoFAAction !== ''}
                  className="px-6 py-2.5 bg-orange-600 hover:bg-orange-500 disabled:bg-gray-300 text-slate-950 text-sm font-medium rounded-lg transition-colors duration-500">{twoFAAction === 'verify' ? 'Verifying...' : 'Verify'}</button>
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-4 p-4 bg-gray-100 rounded-lg sm:flex-row sm:items-center sm:justify-between">
              <div>
                <p className="text-sm font-medium text-gray-700">2FA is disabled</p>
                <p className="text-xs text-gray-400">Add an extra layer of security to your account.</p>
              </div>
              <div className="flex flex-col gap-2 sm:w-64">
                {!user?.oauth_provider && (
                  <input
                    type="password"
                    value={twoFAPassword}
                    onChange={(event) => setTwoFAPassword(event.target.value)}
                    placeholder="Confirm current password"
                    autoComplete="current-password"
                    className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-gray-900 focus:outline-none focus:ring-2 focus:ring-red-500"
                  />
                )}
                <button onClick={handle2FASetup} disabled={twoFAAvailable !== true || twoFAAction !== '' || (!user?.oauth_provider && !twoFAPassword)} className="px-4 py-2 text-sm bg-orange-600 hover:bg-orange-500 disabled:bg-gray-300 text-slate-950 rounded-lg transition-colors duration-300 ease-in-out disabled:cursor-not-allowed">
                  {twoFAAction === 'setup' ? 'Preparing...' : 'Enable 2FA'}
                </button>
              </div>
            </div>
          )}
        </div>

        <section className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm" aria-labelledby="profile-addresses-heading">
          <p className="text-xs font-bold uppercase tracking-widest text-slate-500">Addresses</p>
          <h2 id="profile-addresses-heading" className="mt-2 font-display text-lg font-semibold text-slate-950">Saved delivery addresses</h2>
          <p className="mt-1 text-sm text-slate-600">Choose or update the addresses used at checkout.</p>
          <Link to="/addresses" className="mt-3 inline-flex min-h-11 items-center text-sm font-semibold text-orange-700 underline underline-offset-2">Manage saved addresses</Link>
        </section>
        <p className="text-xs font-bold uppercase tracking-widest text-slate-500">Privacy & account</p>
        <div className="bg-white rounded-xl border border-slate-200 p-6 shadow-sm">
          <h2 className="font-display font-semibold text-lg text-gray-900 mb-4 flex items-center gap-2"><Download size={20} className="text-slate-700" /> Download My Data</h2>
          <p className="text-sm text-gray-600 mb-3">
            Under the Data Privacy Act of 2012 (RA 10173 §18), you have the right to obtain a copy of your personal data in a portable format.
          </p>
          <ul className="text-xs text-gray-400 mb-4 space-y-1 list-disc pl-4">
            <li>Includes your profile information, order history, saved addresses, and activity logs</li>
            <li>Downloaded as a JSON file you can save or transfer</li>
          </ul>
          <button onClick={handleExportData} disabled={exportLoading}
            className="px-4 py-2 text-sm text-orange-700 hover:bg-orange-50 border border-slate-300 rounded-lg transition-colors duration-300 ease-in-out flex items-center gap-2 disabled:opacity-50">
            {exportLoading ? <div className="w-4 h-4 border-2 border-red-300 border-t-orange-600 rounded-full animate-spin" /> : <Download size={14} />}
            {exportLoading ? 'Preparing...' : 'Download My Data'}
          </button>
          {exportError && (
            <div className="mt-3 p-3 bg-slate-100 text-slate-900 text-sm rounded-lg border border-red-200 flex items-center gap-2">
              <AlertCircle size={14} /> {exportError}
            </div>
          )}
        </div>

        <div className="bg-white rounded-xl border border-red-200 p-6 shadow-sm">
          <h2 className="font-display font-semibold text-lg text-red-600 mb-4 flex items-center gap-2"><Trash2 size={20} /> Delete My Account</h2>
          <p className="text-sm text-gray-600 mb-3">
            Under the Data Privacy Act of 2012 (RA 10173 §18), you have the right to request deletion of your personal data.
            This action will permanently anonymize your account and cannot be undone.
          </p>
          <ul className="text-xs text-gray-400 mb-4 space-y-1 list-disc pl-4">
            <li>Your personal information (name, email, phone) will be anonymized</li>
            <li>Order history and transaction records will be retained for tax compliance (BIR requirement)</li>
            <li>Account deletion is blocked until all orders and payments are completed.</li>
          </ul>
          <button ref={deleteTriggerRef} onClick={() => setShowDeleteModal(true)}
            className="px-4 py-2 text-sm text-red-600 hover:bg-red-50 border border-red-300 rounded-lg transition-colors duration-300 ease-in-out flex items-center gap-2">
            <Trash2 size={14} /> Request Account Deletion
          </button>
        </div>
      </div>

      <Modal isOpen={showDeleteModal} onClose={closeDeleteModal} title="Delete your account?" size="md" returnFocusRef={deleteTriggerRef}>
            <div className="flex items-center gap-3 mb-4">
              <div className="w-10 h-10 bg-red-100 rounded-full flex items-center justify-center">
                <AlertTriangle size={20} className="text-red-600" />
              </div>
              <p className="font-semibold text-sm text-red-700">Permanent account deletion</p>
            </div>
            <p className="text-sm text-gray-600 mb-4">
              This will permanently remove your personal data. Transaction records will be retained per BIR regulations.
              This action <strong>cannot be undone</strong>.
            </p>
            {deleteError && (
              <div className="mb-4 p-3 bg-slate-100 text-slate-900 text-sm rounded-lg border border-red-200 flex items-center gap-2">
                <AlertCircle size={16} /> {deleteError}
              </div>
            )}
            <div className="mb-4">
              <label htmlFor="delete-account-confirm" className="block text-sm font-medium text-gray-700 mb-1">Type <strong>DELETE</strong> to confirm:</label>
              <input id="delete-account-confirm" autoFocus type="text" value={deleteConfirmText} onChange={e => setDeleteConfirmText(e.target.value)}
                className="w-full px-3 py-2.5 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-red-500 focus:border-transparent"
                placeholder="DELETE" />
            </div>
            {hasLocalPassword ? <div className="mb-4">
              <label htmlFor="delete-account-password" className="block text-sm font-medium text-gray-700 mb-1">Enter your password:</label>
              <input
                id="delete-account-password"
                type="password"
                value={deletePassword}
                onChange={e => setDeletePassword(e.target.value)}
                className="w-full px-3 py-2.5 border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-red-500 focus:border-transparent"
                placeholder="Current password"
              />
            </div> : (
              <p className="mb-4 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
                This {oauthProviderLabel}-only account has no local password. Typing DELETE confirms this request; if your provider session is no longer recent, you will be asked to sign in again. Your {oauthProviderLabel} account itself will not be deleted.
              </p>
            )}
            {deleteSuccess && (
              <div role="status" className="mb-4 flex items-center gap-2 rounded-lg border border-green-200 bg-green-50 p-3 text-sm text-green-700">
                <Check size={16} /> {deleteSuccess}
              </div>
            )}
            <div className="sticky bottom-0 -mx-5 -mb-5 flex gap-3 border-t border-slate-200 bg-white px-5 py-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
              <button onClick={closeDeleteModal} disabled={Boolean(deleteSuccess)}
                className="flex-1 px-4 py-2.5 text-sm font-medium text-gray-700 bg-gray-100 hover:bg-gray-200 rounded-lg transition-colors duration-300 ease-in-out">
                Cancel
              </button>
              <button onClick={handleDeleteAccount} disabled={deleteConfirmText !== 'DELETE' || (hasLocalPassword && !deletePassword) || deleteLoading || Boolean(deleteSuccess)}
                className="flex-1 px-4 py-2.5 text-sm font-medium text-white bg-red-600 hover:bg-red-700 disabled:bg-gray-300 rounded-lg transition-colors duration-300 ease-in-out flex items-center justify-center gap-2">
                {deleteLoading ? <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" /> : <Trash2 size={14} />}
                Delete Forever
              </button>
            </div>
      </Modal>
    </AccountLayout>
  );
};

export default Profile;



