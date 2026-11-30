import { Request, Response, NextFunction } from "express";
import { IUser } from "../models/user";
import { permissionsForLevels, permissionsForRole, resolveAdminRole } from "../utils/adminRbac/rolePermissions";
import { getEffectiveAccessForUser, adminAccessLevelsForResponse } from "../utils/adminRbac/roleAccess";
// Handler to get current authenticated user
export const GetCurrentUser = async (req: Request, res: Response, next: NextFunction) => {
  try {
    // User should be attached to req by protect middleware
    const user = req.user as IUser;

    if (!user) {
      return res.status(401).json({
        success: false,
        msg: "User not found. Please authenticate."
      });
    }

    // Return user data without sensitive information
    console.log('📤 GetCurrentUser - companyBlockedDates from DB:', user.companyBlockedDates);
    console.log('📤 GetCurrentUser - companyBlockedRanges from DB:', user.companyBlockedRanges);

    const adminPermissions = user.role === 'admin'
      ? [...(user.adminPermissionLevels ? permissionsForLevels(user.adminPermissionLevels) : permissionsForRole(resolveAdminRole(user.adminRole)))]
      : undefined;
    // The legacy permission array only advertises write-derived permissions.
    // Return the same effective area levels the server authorizes with so a
    // support-read staff member can open the read-only inbox.
    const adminAccessLevels = user.role === 'admin'
      ? adminAccessLevelsForResponse(await getEffectiveAccessForUser(user))
      : undefined;

    return res.status(200).json({
      success: true,
      user: {
        _id: user._id,
        name: user.name,
        email: user.email,
        phone: user.phone,
        // FT4-4.2: profile settings, the header avatar and the chat widget read
        // the picture from /me; it was never returned, so every upload looked
        // like it had failed (letter placeholder). Signed on the way out by
        // middlewares/signProfileImages.ts.
        profileImage: user.profileImage || null,
        role: user.role,
        adminRole: user.adminRole,
        adminPermissions,
        adminPermissionLevels: user.role === 'admin' ? (user as any).adminPermissionLevels : undefined,
        adminAccessLevels,
        supportAccessLevel: adminAccessLevels?.support || 'none',
        isEmailVerified: user.isEmailVerified || false,
        isPhoneVerified: user.isPhoneVerified || false,
        vatNumber: user.vatNumber,
        isVatVerified: user.isVatVerified,
        idProofUrl: user.idProofUrl,
        idProofFileName: user.idProofFileName,
        idProofUploadedAt: user.idProofUploadedAt,
        isIdVerified: user.isIdVerified,
        idCountryOfIssue: user.idCountryOfIssue,
        idExpirationDate: user.idExpirationDate,
        professionalStatus: user.professionalStatus,
        approvedBy: user.approvedBy,
        approvedAt: user.approvedAt,
        rejectionReason: user.rejectionReason,
        suspensionReason: user.suspensionReason,
        businessInfo: user.businessInfo,
        hourlyRate: user.hourlyRate,
        currency: user.currency,
        serviceCategories: user.serviceCategories,
        blockedDates: user.blockedDates,
        blockedRanges: user.blockedRanges,
        companyAvailability: user.companyAvailability,
        companyBlockedDates: user.companyBlockedDates,
        companyBlockedRanges: user.companyBlockedRanges,
        profileCompletedAt: user.profileCompletedAt,
        professionalOnboardingCompletedAt: user.professionalOnboardingCompletedAt,
        points: user.points || 0,
        pointsExpiry: user.pointsExpiry || null,
        loyaltyLevel: user.loyaltyLevel || 'Bronze',
        professionalLevel: user.professionalLevel || null,
        totalSpent: user.totalSpent,
        totalBookings: user.totalBookings,
        employee: user.employee,
        availability: user.availability,
        timeZone: user.timeZone,
        customerType: user.customerType,
        businessName: user.businessName,
        companyAddress: user.companyAddress,
        location: user.location,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt
      }
    });

  } catch (error: any) {
    console.error('GetCurrentUser error:', error);
    return res.status(500).json({
      success: false,
      msg: "We couldn't load your account. Please try again."
    });
  }
};
